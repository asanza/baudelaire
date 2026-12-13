import { jsPDF } from 'jspdf';
import type { Iec62443AuditReport, SecurityCheckStatus } from '../types/modbusSecurity';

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

  // Formal Header Banner
  doc.setFillColor(15, 23, 42);
  doc.rect(0, 0, pageWidth, 28, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('IEC 62443-4-2 (SL-1) Modbus RTU Security Assessment', margin, 12);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(148, 163, 184);
  doc.text(
    `Report ID: ${report.reportId}   |   Generated: ${new Date(report.generatedAt).toLocaleString()}   |   Tool: Baudelaire`,
    margin,
    20
  );

  y = 35;

  // Overall Verdict Box
  const v = verdictLabel(report.overallVerdict);
  doc.setFillColor(...v.bg);
  doc.roundedRect(margin, y, contentWidth, 14, 2, 2, 'F');
  doc.setTextColor(...v.fg);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text(`OVERALL VERDICT: ${v.title}`, margin + 4, y + 9);
  y += 20;

  // Target Device & Environment Metadata
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(margin, y, contentWidth, 26, 2, 2, 'FD');
  doc.setTextColor(15, 23, 42);
  doc.setFontSize(9);

  const leftColX = margin + 4;
  const rightColX = margin + contentWidth / 2 + 2;

  doc.setFont('helvetica', 'bold');
  doc.text('Target Device / Map:', leftColX, y + 7);
  doc.text('Serial Port:', leftColX, y + 14);
  doc.text('Test Profile:', leftColX, y + 21);

  doc.text('Modbus Slave ID:', rightColX, y + 7);
  doc.text('Line Parameters:', rightColX, y + 14);
  doc.text('Summary Counts:', rightColX, y + 21);

  doc.setFont('helvetica', 'normal');
  doc.text(report.deviceName.slice(0, 42), leftColX + 35, y + 7);
  doc.text(report.portLabel.slice(0, 42), leftColX + 35, y + 14);
  doc.text('SL-1 Active Read/Write Suite', leftColX + 35, y + 21);

  doc.text(String(report.slaveId), rightColX + 32, y + 7);
  doc.text(
    `${report.serialParams} (${report.mappedPointsCount} pts · ${report.totalFramesSent} frames)`,
    rightColX + 32,
    y + 14
  );
  doc.text(
    `${report.summary.passed} Pass · ${report.summary.failed} Fail · ${report.summary.warnings} Warn · ${(report.durationMs / 1000).toFixed(1)}s`,
    rightColX + 32,
    y + 21
  );

  y += 33;

  // Section Heading: Automated Probe Results
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('1. Automated Security Verification Results', margin, y);
  y += 5;

  for (const item of report.results) {
    const findingLines = doc.splitTextToSize(`Finding: ${item.finding}`, contentWidth - 8);
    const remLines = doc.splitTextToSize(`Remediation: ${item.remediation}`, contentWidth - 8);
    const txLines = item.txHex
      ? doc.splitTextToSize(`TX: ${item.txHex}`, contentWidth - 8).slice(0, 2)
      : [];
    const rxLines = item.rxHex
      ? doc.splitTextToSize(`RX: ${item.rxHex}`, contentWidth - 8).slice(0, 2)
      : [];

    const blockHeight =
      14 +
      findingLines.length * 4 +
      remLines.length * 4 +
      (txLines.length + rxLines.length) * 3.8 +
      4;

    ensureSpace(blockHeight);

    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(margin, y, contentWidth, blockHeight, 1.5, 1.5, 'FD');

    // Status pill inside card
    const sc = statusColors(item.status);
    doc.setFillColor(...sc.bg);
    doc.roundedRect(pageWidth - margin - 24, y + 3, 20, 6, 1, 1, 'F');
    doc.setTextColor(...sc.fg);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(item.status, pageWidth - margin - 14, y + 7, { align: 'center' });

    // CR + Name
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text(`${item.crId} — ${item.name}`, margin + 4, y + 7);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(
      `${item.frTitle}  |  Target: ${item.probeTarget}  |  ${item.framesSent} frames  |  ${item.durationMs}ms`,
      margin + 4,
      y + 11.5
    );

    let cy = y + 16;
    doc.setFontSize(8.2);
    doc.setTextColor(30, 41, 59);
    doc.text(findingLines, margin + 4, cy);
    cy += findingLines.length * 4;

    if (txLines.length > 0 || rxLines.length > 0) {
      doc.setFont('courier', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(71, 85, 105);
      if (txLines.length > 0) {
        doc.text(txLines, margin + 4, cy);
        cy += txLines.length * 3.8;
      }
      if (rxLines.length > 0) {
        doc.text(rxLines, margin + 4, cy);
        cy += rxLines.length * 3.8;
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
    const reasonLines = doc.splitTextToSize(note.reason, contentWidth - 8);
    const h = 9 + reasonLines.length * 4;
    ensureSpace(h);
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(margin, y, contentWidth, h, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(51, 65, 85);
    doc.text(`${note.crId} — ${note.title} (MANUAL / OUT OF SCOPE)`, margin + 4, y + 5.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text(reasonLines, margin + 4, y + 10);
    y += h + 2.5;
  }

  // Page numbers footer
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
