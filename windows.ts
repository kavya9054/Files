// PK Jan Sewa Printing System: Windows 11 Hardware Print Spooler Engine
// Directly interfaces with Windows 11 Spooler (spoolsv.exe) via PowerShell and .NET PrintDocument

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PrinterEngine, SpoolerJobStatus, SpoolerJobState } from './types.js';
import type { PrinterInfo, PrintOptions, PrintResult } from '../types.js';

const execFileAsync = promisify(execFile);

export class WindowsPrinterEngine implements PrinterEngine {
  public readonly name = 'Windows 11 Native Spooler Engine';

  /**
   * Validates printer name against strict allowlist regex.
   * Allows legitimate Windows queue names (including brackets like "[334A7B]",
   * colons, slashes for UNC/network queues, commas, and pluses) while rejecting
   * empty names, ASCII control characters, quotes, and shell metacharacters.
   */
  public validatePrinterName(name: string): void {
    if (!name || typeof name !== 'string') {
      throw new Error('Invalid printer name: must be a non-empty string');
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error('Invalid printer name syntax rejected for security: control characters are not permitted');
    }
    const trimmed = name.trim();
    const validPattern = /^[a-zA-Z0-9 _().\-#[\]:/\\,+]{1,128}$/;
    if (!validPattern.test(trimmed)) {
      throw new Error(`Invalid printer name syntax rejected for security: "${name}"`);
    }
  }

  /**
   * Safely serializes a dynamic string for PowerShell execution using Base64 UTF-8 encoding.
   * Completely eliminates shell quoting and subexpression evaluation risks.
   */
  private toPsString(value: string): string {
    const b64 = Buffer.from(value, 'utf8').toString('base64');
    return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
  }

  private async runPowerShell(script: string): Promise<string> {
    const { stdout, stderr } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ], {
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });

    if (stderr && stderr.trim().length > 0) {
      // PowerShell sometimes outputs warnings to stderr; log if unexpected
      if (process.env.DEBUG) console.warn('[WindowsPrinterEngine PS stderr]', stderr);
    }

    return stdout.trim();
  }

  public async listPrinters(): Promise<PrinterInfo[]> {
    const script = `
      $printers = Get-CimInstance Win32_Printer | Select-Object Name, Default, PrinterStatus, WorkOffline, DriverName, PortName
      $result = @()
      foreach ($p in $printers) {
        $statusStr = if ($p.WorkOffline) {
          'Offline'
        } else {
          switch ($p.PrinterStatus) {
            3 { 'Ready' }
            4 { 'Ready' }
            5 { 'Ready' }
            6 { 'Error' }
            7 { 'Offline' }
            1 { 'Unknown' }
            2 { 'Unknown' }
            default { 'Ready' }
          }
        }
        $result += [PSCustomObject]@{
          name = $p.Name
          isDefault = [bool]$p.Default
          status = $statusStr
          driverName = $p.DriverName
          portName = $p.PortName
          isCanon = ($p.Name -like '*Canon*' -or $p.DriverName -like '*Canon*')
        }
      }
      $result | ConvertTo-Json -Compress
    `;

    try {
      const output = await this.runPowerShell(script);
      if (!output) return [];

      const parsed = JSON.parse(output);
      const items = Array.isArray(parsed) ? parsed : [parsed];

      return items.map((item: any) => ({
        name: item.name,
        isDefault: Boolean(item.isDefault),
        status: (item.status as any) || 'Ready',
        driverName: item.driverName || undefined,
        portName: item.portName || undefined,
        isCanon: Boolean(item.isCanon),
      }));
    } catch (err: any) {
      console.error('Failed to list Windows printers:', err.message);
      return [];
    }
  }

  public async getDefaultPrinter(): Promise<string | null> {
    const script = `
      $def = Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -ExpandProperty Name
      if ($def) { $def } else {
        $first = Get-CimInstance Win32_Printer | Select-Object -First 1 -ExpandProperty Name
        $first
      }
    `;
    try {
      const output = await this.runPowerShell(script);
      return output || null;
    } catch {
      return null;
    }
  }

  public async checkPrinterStatus(printerName?: string): Promise<'Ready' | 'Offline' | 'PaperJam' | 'Error' | 'Unknown'> {
    const target = printerName || (await this.getDefaultPrinter());
    if (!target) return 'Unknown';

    try {
      this.validatePrinterName(target);
    } catch {
      return 'Unknown';
    }

    const psTarget = this.toPsString(target);
    const script = `
      $target = ${psTarget}
      $p = Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $target } | Select-Object -First 1
      if (-not $p) { 'Offline' }
      elseif ($p.WorkOffline) { 'Offline' }
      else {
        switch ($p.PrinterStatus) {
          3 { 'Ready' }
          4 { 'Ready' }
          5 { 'Ready' }
          6 { 'Error' }
          7 { 'Offline' }
          default { 'Ready' }
        }
      }
    `;

    try {
      const status = await this.runPowerShell(script);
      return (status as any) || 'Ready';
    } catch {
      return 'Unknown';
    }
  }

  public async printDocument(filePath: string, options: PrintOptions): Promise<PrintResult> {
    const printer = options.printerName || (await this.getDefaultPrinter());
    if (!printer) {
      return {
        success: false,
        printerName: 'Unknown',
        status: 'submitted_to_spooler',
        error: 'No target printer available or configured on this Windows PC.',
      };
    }

    try {
      this.validatePrinterName(printer);
    } catch (err: any) {
      return {
        success: false,
        printerName: printer,
        status: 'submitted_to_spooler',
        error: err.message,
      };
    }

    const resolvedPath = path.resolve(filePath);
    if (!fs.existsSync(resolvedPath)) {
      return {
        success: false,
        printerName: printer,
        status: 'submitted_to_spooler',
        error: `File not found on local disk: ${filePath}`,
      };
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const psPrinter = this.toPsString(printer);
    const psPath = this.toPsString(resolvedPath);
    const copies = Math.max(1, Math.min(100, Math.floor(Number(options.copies) || 1)));
    const isColor = options.colorMode === 'color';
    const isDuplex = options.printSides === 'double';

    let script = '';

    if (ext === '.jpg' || ext === '.jpeg' || ext === '.png') {
      // Use .NET System.Drawing.Printing for native image printing
      script = `
        Add-Type -AssemblyName System.Drawing
        $doc = New-Object System.Drawing.Printing.PrintDocument
        $doc.PrinterSettings.PrinterName = ${psPrinter}
        $doc.PrinterSettings.Copies = ${copies}
        $doc.DefaultPageSettings.Color = ${isColor ? '$true' : '$false'}
        $doc.PrinterSettings.Duplex = ${isDuplex ? '[System.Drawing.Printing.Duplex]::Vertical' : '[System.Drawing.Printing.Duplex]::Simplex'}

        $image = [System.Drawing.Image]::FromFile(${psPath})

        $doc.add_PrintPage({
          param($sender, $ev)
          $rect = $ev.MarginBounds
          $ev.Graphics.DrawImage($image, $rect)
          $ev.HasMorePages = $false
        })

        try {
          $doc.Print()
          $image.Dispose()
          Write-Output "SUCCESS"
        } catch {
          $image.Dispose()
          Write-Error $_.Exception.Message
        }
      `;
    } else {
      // PDF documents: Dispatched to Windows shell printto handler or Acrobat/Sumatra if present
      script = `
        $printer = ${psPrinter}
        $filePath = ${psPath}
        # Check for SumatraPDF or Acrobat reader command line, fallback to Shell PrintTo
        $sumatra = (Get-Command SumatraPDF.exe -ErrorAction SilentlyContinue).Source
        if ($sumatra) {
          $duplexArg = if (${isDuplex ? '$true' : '$false'}) { "-print-settings duplex" } else { "-print-settings simplex" }
          $colorArg = if (${isColor ? '$true' : '$false'}) { "color" } else { "monochrome" }
          $copiesArg = "${copies}x"
          Start-Process -FilePath $sumatra -ArgumentList @('-print-to', $printer, '-silent', '-print-settings', "$duplexArg,$colorArg,$copiesArg", $filePath) -Wait
          Write-Output "SUCCESS"
        } else {
          # Standard Windows Spooler PrintTo verb
          $process = Start-Process -FilePath $filePath -Verb PrintTo -ArgumentList @($printer) -PassThru
          Start-Sleep -Seconds 2
          if ($process -and -not $process.HasExited) {
            # Allow spooler to capture file then terminate viewer
            Start-Sleep -Seconds 3
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
          }
          Write-Output "SUCCESS"
        }
      `;
    }

    try {
      const output = await this.runPowerShell(script);
      if (!output.includes('SUCCESS')) {
        return {
          success: false,
          printerName: printer,
          status: 'submitted_to_spooler',
          error: `Windows spooler dispatch failed: ${output}`,
        };
      }

      // Query spooler for newly created job ID
      let spoolJobId: number | undefined;
      try {
        const jobQuery = `
          $printer = ${psPrinter}
          $job = Get-PrintJob -PrinterName $printer -ErrorAction SilentlyContinue | Sort-Object Id -Descending | Select-Object -First 1
          if ($job) { $job.Id } else {
            $cimJob = Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue | Where-Object { $_.HostPrintQueue -eq $printer -or ($_.Name -and $_.Name.StartsWith($printer)) } | Sort-Object JobId -Descending | Select-Object -First 1
            if ($cimJob) { $cimJob.JobId } else { 0 }
          }
        `;
        const jobOutput = await this.runPowerShell(jobQuery);
        const parsedId = parseInt(jobOutput.trim(), 10);
        if (parsedId > 0) spoolJobId = parsedId;
      } catch {
        // Spool job ID query is advisory
      }

      return {
        success: true,
        spoolJobId,
        printerName: printer,
        status: 'submitted_to_spooler',
      };
    } catch (err: any) {
      return {
        success: false,
        printerName: printer,
        status: 'submitted_to_spooler',
        error: `Spooler execution error: ${err.message}`,
      };
    }
  }

  public async getJobStatus(printerName: string, jobId: number): Promise<SpoolerJobStatus> {
    try {
      this.validatePrinterName(printerName);
    } catch {
      return {
        jobId,
        printerName,
        state: 'not_found',
      };
    }

    const safeJobId = Math.floor(Math.abs(Number(jobId) || 0));
    const psPrinter = this.toPsString(printerName);
    const script = `
      $safePrinter = ${psPrinter}
      $id = ${safeJobId}

      $job = $null
      try {
        $job = Get-PrintJob -PrinterName $safePrinter -ErrorAction SilentlyContinue | Where-Object { $_.Id -eq $id }
      } catch {
        $job = $null
      }

      if (-not $job) {
        try {
          $job = Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue | Where-Object {
            ($_.HostPrintQueue -eq $safePrinter -or ($_.Name -and $_.Name.StartsWith($safePrinter))) -and $_.JobId -eq $id
          }
        } catch {
          $job = $null
        }
      }

      if (-not $job) {
        Write-Output 'NOT_FOUND'
      } else {
        $rawStatus = if ($job.JobStatus) { [string]$job.JobStatus } elseif ($job.Status) { [string]$job.Status } else { '' }
        $docName = if ($job.DocumentName) { [string]$job.DocumentName } elseif ($job.Document) { [string]$job.Document } else { '' }
        $pages = if ($job.PagesPrinted -ne $null) { [int]$job.PagesPrinted } else { 0 }
        $total = if ($job.TotalPages -ne $null) { [int]$job.TotalPages } else { 0 }

        [PSCustomObject]@{
          jobId = $id
          printerName = $safePrinter
          rawStatus = $rawStatus
          documentName = $docName
          pagesPrinted = $pages
          totalPages = $total
        } | ConvertTo-Json -Compress
      }
    `;

    try {
      const output = await this.runPowerShell(script);
      if (!output || output === 'NOT_FOUND') {
        return {
          jobId,
          printerName,
          state: 'not_found',
        };
      }

      let parsed: any;
      try {
        parsed = JSON.parse(output);
      } catch {
        return {
          jobId,
          printerName,
          state: 'not_found',
        };
      }

      const raw = String(parsed.rawStatus || '').toLowerCase();
      let state: SpoolerJobState = 'processing';
      let errorDetails: string | undefined;

      if (
        raw.includes('error') ||
        raw.includes('paperout') ||
        raw.includes('paperjam') ||
        raw.includes('offline') ||
        raw.includes('user intervention')
      ) {
        state = 'error';
        errorDetails = `Windows spooler reported hardware error: ${parsed.rawStatus || 'Printer error'}`;
      } else if (raw.includes('paused') || raw.includes('blocked')) {
        state = 'paused';
        errorDetails = 'Print job is paused in Windows Spooler';
      } else if (raw.includes('printing')) {
        state = 'printing';
      } else if (raw.includes('printed') || raw.includes('complete')) {
        state = 'completed';
      } else if (raw.includes('spooling') || raw.includes('rendering') || raw.includes('retained')) {
        state = 'processing';
      } else {
        state = 'processing';
      }

      return {
        jobId,
        printerName,
        state,
        rawStatus: parsed.rawStatus,
        documentName: parsed.documentName,
        pagesPrinted: parsed.pagesPrinted,
        totalPages: parsed.totalPages,
        errorDetails,
      };
    } catch (err: any) {
      return {
        jobId,
        printerName,
        state: 'processing',
        errorDetails: `Spooler query warning: ${err.message}`,
      };
    }
  }
}
