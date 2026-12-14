import { jsPDF } from 'jspdf';
import type { Iec62443AuditReport, SecurityCheckStatus } from '../types/modbusSecurity';
import { getTestReproductionSpec } from './modbusSecurityRepro';

function pdfSafeText(text: string): string {
  return text
    .replace(/\u2192/g, '->')
    .replace(/\u2248/g, '~')
    .replace(/\u2265/g, '>=')
    .replace(/\u2264/g, '<=')
    .replace(/\u03a9/g, 'Ohm')
    .replace(/\u2014/g, '--')
    .replace(/\u2013/g, '-');
}

function statusColors(status: SecurityCheckStatus): {
  bg: [number, number, number];
  fg: [number, number, number];
} {
  if (status === 'PASS') return { bg: [220, 252, 231], fg: [21, 128, 61] };
  if (status === 'FAIL') return { bg: [254, 226, 226], fg: [185, 28, 28] };
  if (status === 'WARN') return { bg: [254, 243, 199], fg: [180, 83, 9] };
  return { bg: [241, 245, 249], fg: [71, 85, 105] };
}

function verdictLabel(verdict: Iec62443AuditReport['overallVerdict']): {
  title: string;
  bg: [number, number, number];
  fg: [number, number, number];
} {
  if (verdict === 'PASS') {
    return { title: 'PASS — IEC 62443-4-2 SL-1', bg: [22, 163, 74], fg: [255, 255, 255] };
  }
  if (verdict === 'PASS_WITH_COMPENSATING_CONTROLS') {
    return {
      title: 'PASS WITH COMPENSATING CONTROLS (SL-1)',
      bg: [217, 119, 6],
      fg: [255, 255, 255],
    };
  }
  return { title: 'FAIL — NON-COMPLIANT (SL-1)', bg: [220, 38, 38], fg: [255, 255, 255] };
}

export function exportIec62443PdfReport(report: Iec62443AuditReport): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = pageWidth - margin * 2;
  let y = 0;

  const ensureSpace = (neededMm: number) => {
    if (y + neededMm > pageHeight - 16) {
      doc.addPage();
      y = 16;
    }
  };

  const wrap = (text: string, maxWidthMm: number): string[] =>
    doc.splitTextToSize(pdfSafeText(text), maxWidthMm) as string[];

  // Formal Header Banner (bounded & wrapped cleanly)
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  const titleLines = wrap(
    'IEC 62443-4-2 (SL-1) Modbus RTU Security Assessment',
    contentWidth
  );
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  const headerSubLines = wrap(
    `Report ID: ${report.reportId}  |  Generated: ${new Date(report.generatedAt).toLocaleString()}  |  Tool: Baudelaire`,
    contentWidth
  );
  const bannerHeight = 10 + titleLines.length * 5.8 + headerSubLines.length * 4 + 4;

  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, bannerHeight, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(titleLines, margin, 11);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(148, 163, 184);
  doc.text(headerSubLines, margin, 11 + titleLines.length * 5.8 + 1);

  y = bannerHeight + 6;

  // Overall Verdict Box
  const v = verdictLabel(report.overallVerdict);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  const verdictLines = wrap(`OVERALL VERDICT: ${v.title}`, contentWidth - 8);
  const verdictHeight = 6 + verdictLines.length * 5;
  doc.setFillColor(...v.bg);
  doc.roundedRect(margin, y, contentWidth, verdictHeight, 2, 2, 'F');
  doc.setTextColor(...v.fg);
  doc.text(verdictLines, margin + 4, y + 7.5);
  y += verdictHeight + 5;

  // Target Device & Environment Metadata (strictly bounded 2-column wrapped layout)
  const leftColX = margin + 4;
  const leftLabelW = 32;
  const leftValX = leftColX + leftLabelW;
  const leftColRightEdge = margin + contentWidth * 0.52 - 3;
  const leftValMaxW = leftColRightEdge - leftValX;

  const rightColX = margin + contentWidth * 0.54;
  const rightLabelW = 29;
  const rightValX = rightColX + rightLabelW;
  const rightColRightEdge = margin + contentWidth - 4;
  const rightValMaxW = rightColRightEdge - rightValX;

  const isHardwareProbe = report.serialParams.includes('BFI-1') || report.portLabel.includes('BFI-1');
  const testProfileLabel = isHardwareProbe
    ? 'SL-1 Hardware Probe Suite (BFI-1)'
    : 'SL-1 Active Read/Write Suite';

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  const metaRows = [
    {
      leftLabel: 'Target Device / Map:',
      leftLines: wrap(report.deviceName, leftValMaxW),
      rightLabel: 'Modbus Slave ID:',
      rightLines: wrap(String(report.slaveId), rightValMaxW),
    },
    {
      leftLabel: 'Serial Port:',
      leftLines: wrap(report.portLabel, leftValMaxW),
      rightLabel: 'Line Parameters:',
      rightLines: wrap(
        `${report.serialParams} (${report.mappedPointsCount} pts · ${report.totalFramesSent.toLocaleString()} frames)`,
        rightValMaxW
      ),
    },
    {
      leftLabel: 'Test Profile:',
      leftLines: wrap(testProfileLabel, leftValMaxW),
      rightLabel: 'Summary Counts:',
      rightLines: wrap(
        `${report.summary.passed} Pass · ${report.summary.failed} Fail · ${report.summary.warnings} Warn · ${(report.durationMs / 1000).toFixed(1)}s`,
        rightValMaxW
      ),
    },
  ];

  const rowLineHeight = 4.0;
  const rowGap = 2.2;
  const totalMetaRowsHeight = metaRows.reduce(
    (sum, r) => sum + Math.max(r.leftLines.length, r.rightLines.length, 1) * rowLineHeight + rowGap,
    0
  );
  const metaBoxHeight = 6 + totalMetaRowsHeight;

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(margin, y, contentWidth, metaBoxHeight, 2, 2, 'FD');

  let rowY = y + 6.5;
  for (const row of metaRows) {
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.text(row.leftLabel, leftColX, rowY);
    doc.text(row.rightLabel, rightColX, rowY);

    doc.setFont('helvetica', 'normal');
    doc.setTextColor(51, 65, 85);
    doc.text(row.leftLines, leftValX, rowY);
    doc.text(row.rightLines, rightValX, rowY);

    const lineCnt = Math.max(row.leftLines.length, row.rightLines.length, 1);
    rowY += lineCnt * rowLineHeight + rowGap;
  }

  y += metaBoxHeight + 7;

  // Section Heading: Automated Probe Results
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('1. Automated Security Verification Results', margin, y);
  y += 5;

  for (const item of report.results) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.2);
    const cardTitleLines = wrap(`${item.crId} — ${item.name}`, contentWidth - 32);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    const subMetaLines = wrap(
      `${item.frTitle}  |  Target: ${item.probeTarget}  |  ${item.framesSent.toLocaleString()} frames  |  ${item.durationMs}ms`,
      contentWidth - 8
    );

    doc.setFontSize(8.1);
    const findingLines = wrap(`Finding: ${item.finding}`, contentWidth - 8);
    const remLines = wrap(`Remediation: ${item.remediation}`, contentWidth - 8);

    doc.setFont('courier', 'normal');
    doc.setFontSize(7.1);
    const txLines = item.txHex
      ? wrap(`TX: ${item.txHex}`, contentWidth - 8).slice(0, 2)
      : [];
    const rxLines = item.rxHex
      ? wrap(`RX: ${item.rxHex}`, contentWidth - 8).slice(0, 2)
      : [];

    const titleH = Math.max(6.5, cardTitleLines.length * 4.2);
    const subMetaH = subMetaLines.length * 3.5;
    const blockHeight =
      5 +
      titleH +
      subMetaH +
      2.5 +
      findingLines.length * 3.9 +
      (txLines.length + rxLines.length) * 3.6 +
      remLines.length * 3.9 +
      3.5;

    ensureSpace(blockHeight);

    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(margin, y, contentWidth, blockHeight, 1.5, 1.5, 'FD');

    // Status pill inside card (top right)
    const sc = statusColors(item.status);
    doc.setFillColor(...sc.bg);
    doc.roundedRect(pageWidth - margin - 24, y + 3, 20, 6, 1, 1, 'F');
    doc.setTextColor(...sc.fg);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(item.status, pageWidth - margin - 14, y + 7, { align: 'center' });

    // Wrapped CR + Title
    let cy = y + 6.8;
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.2);
    doc.text(cardTitleLines, margin + 4, cy);
    cy += titleH;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(subMetaLines, margin + 4, cy);
    cy += subMetaH + 1.5;

    doc.setFontSize(8.1);
    doc.setTextColor(30, 41, 59);
    doc.text(findingLines, margin + 4, cy);
    cy += findingLines.length * 3.9;

    if (txLines.length > 0 || rxLines.length > 0) {
      doc.setFont('courier', 'normal');
      doc.setFontSize(7.1);
      doc.setTextColor(71, 85, 105);
      if (txLines.length > 0) {
        doc.text(txLines, margin + 4, cy);
        cy += txLines.length * 3.6;
      }
      if (rxLines.length > 0) {
        doc.text(rxLines, margin + 4, cy);
        cy += rxLines.length * 3.6;
      }
    }

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(51, 65, 85);
    doc.text(remLines, margin + 4, cy + 0.5);

    y += blockHeight + 3;
  }

  // Out-of-scope / Manual Controls Section
  ensureSpace(40);
  y += 3;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('2. Non-Wire / Manual SL-1 Verification Scope', margin, y);
  y += 5;

  for (const note of report.outOfScopeNotes) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    const noteTitleLines = wrap(
      `${note.crId} — ${note.title} (MANUAL / OUT OF SCOPE)`,
      contentWidth - 8
    );
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    const reasonLines = wrap(note.reason, contentWidth - 8);
    const h = 5 + noteTitleLines.length * 4 + reasonLines.length * 3.8 + 2.5;
    ensureSpace(h);

    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(margin, y, contentWidth, h, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(51, 65, 85);
    doc.text(noteTitleLines, margin + 4, y + 5.2);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text(reasonLines, margin + 4, y + 5.2 + noteTitleLines.length * 4 + 0.5);
    y += h + 2.5;
  }

  // =========================================================================
  // Page 2+: Appendix — Detailed Test Methodology & Reproducibility Reference
  // =========================================================================
  doc.addPage();
  y = 0;

  // Appendix Header Banner
  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 24, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text('3. Detailed Test Methodology & Third-Party Reproducibility Guide', margin, 11);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(148, 163, 184);
  const appSubLines = wrap(
    `Independent Replication Reference for Report ${report.reportId} · ${report.deviceName}`,
    contentWidth
  );
  doc.text(appSubLines, margin, 17.5);
  y = 30;

  // Baseline Environment & Protocol Constants Box
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  const envIntroLines = wrap(
    `Execution Mode: ${testProfileLabel} | Target Slave ID: ${report.slaveId} (0x${report.slaveId.toString(16).toUpperCase().padStart(2, '0')}) | Line Framing: ${report.serialParams}. ` +
      `All Modbus RTU ADUs use Big-Endian payload words with IEEE/MODBUS CRC-16 (polynomial 0xA001 reflected / 0x8005 normal, initial register 0xFFFF, appended LSB-first [CRC_LO, CRC_HI]). ` +
      `Silent interval timers follow Modbus Over Serial Line v1.02: T1.5 = 750 us and T3.5 = 1,750 us for baud > 19,200 bps (or 1.5x / 3.5x character times of 11 bits/char for <= 19,200 bps).`,
    contentWidth - 8
  );
  const envBoxH = 10 + envIntroLines.length * 3.8 + 2;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, y, contentWidth, envBoxH, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text('Apparatus, Protocol Framing & Liveness Probe Specification', margin + 4, y + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(51, 65, 85);
  doc.text(envIntroLines, margin + 4, y + 10.5);
  y += envBoxH + 5;

  // Per-Test Detailed Reproducibility Cards
  report.results.forEach((item, index) => {
    const spec = getTestReproductionSpec(item, report);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.2);
    const headerLines = wrap(
      `Test 3.${index + 1} · ${item.crId} — ${item.name}`,
      contentWidth - 32
    );

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    const objectiveLines = wrap(spec.objective, contentWidth - 10);
    const preconditionLines = wrap(spec.preconditions, contentWidth - 10);
    const procedureLines = wrap(spec.procedure, contentWidth - 10);
    const acceptanceLines = wrap(spec.acceptanceCriteria, contentWidth - 10);

    doc.setFont('courier', 'normal');
    doc.setFontSize(7.0);
    const evidenceLines = wrap(
      `${item.probeTarget}${item.txHex ? ` | TX: ${item.txHex}` : ''}${item.rxHex ? ` | RX: ${item.rxHex}` : ''}`,
      contentWidth - 10
    );

    const drawSections: Array<{ label: string; lines: string[]; mono?: boolean }> = [
      { label: 'Objective:', lines: objectiveLines },
      { label: 'Setup & Preconditions:', lines: preconditionLines },
      { label: 'Reproducible Procedure:', lines: procedureLines },
      { label: 'Pass / Fail Criteria:', lines: acceptanceLines },
      { label: 'Recorded Evidence:', lines: evidenceLines, mono: true },
    ];

    const headerH = Math.max(6.5, headerLines.length * 4.3);
    const bodyH = drawSections.reduce((acc, s) => {
      const lh = s.mono ? 3.5 : 3.7;
      return acc + 3.8 + s.lines.length * lh + 1.5;
    }, 0);
    const cardH = 5 + headerH + bodyH + 2.5;

    ensureSpace(cardH);

    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(margin, y, contentWidth, cardH, 1.5, 1.5, 'FD');

    const sc = statusColors(item.status);
    doc.setFillColor(...sc.bg);
    doc.roundedRect(pageWidth - margin - 24, y + 3, 20, 5.8, 1, 1, 'F');
    doc.setTextColor(...sc.fg);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.8);
    doc.text(item.status, pageWidth - margin - 14, y + 6.8, { align: 'center' });

    let cy = y + 6.6;
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.2);
    doc.text(headerLines, margin + 4, cy);
    cy += headerH + 0.5;

    for (const sec of drawSections) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      doc.setTextColor(30, 41, 59);
      doc.text(sec.label, margin + 4, cy);
      cy += 3.6;

      if (sec.mono) {
        doc.setFont('courier', 'normal');
        doc.setFontSize(7.0);
        doc.setTextColor(71, 85, 105);
        doc.text(sec.lines, margin + 6, cy);
        cy += sec.lines.length * 3.5 + 1.5;
      } else {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.8);
        doc.setTextColor(51, 65, 85);
        doc.text(sec.lines, margin + 6, cy);
        cy += sec.lines.length * 3.7 + 1.5;
      }
    }

    y += cardH + 3.5;
  });

  // Page numbers footer on every page
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `Baudelaire · Formal IEC 62443-4-2 SL-1 Modbus RTU Security Audit Report`,
      margin,
      pageHeight - 7
    );
    doc.text(`Page ${p} of ${totalPages}`, pageWidth - margin, pageHeight - 7, { align: 'right' });
  }

  const stamp = new Date(report.generatedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  doc.save(`baudelaire-iec62443-sl1-report-${stamp}.pdf`);
}
