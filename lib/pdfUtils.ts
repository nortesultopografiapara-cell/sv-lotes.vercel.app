import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';
import {
    registerDocumentValidation,
    rememberDocumentValidation,
    type DocumentValidationReference,
} from '@/lib/documentValidation/client';

/** Onde termina o conteúdo da última página, na unidade do próprio documento. */
export type DocumentValidationPlacement = {
    contentEndY: number;
};

const FOOTER_RESERVED_MM = 18;
const VALIDATION_GAP_MM = 5;
const VALIDATION_BLOCK_MM = 30;
const VALIDATION_BLOCK_NO_CODE_MM = 16;
const VALIDATION_QR_MM = 22;

const mmToDocUnits = (doc: jsPDF, mm: number) => (mm * 72) / 25.4 / doc.internal.scaleFactor;

const validationAddress = (url: string) => {
    try {
        const parsed = new URL(url);
        return `${parsed.host}${parsed.pathname}`;
    } catch {
        return 'svlotes.com.br/validar';
    }
};

const drawValidationBlock = (
    doc: jsPDF,
    top: number,
    companyName: string,
    timestamp: string,
    registered: { code: string; url: string } | null,
    qrBase64: string | null,
) => {
    const mm = (v: number) => mmToDocUnits(doc, v);
    const pageWidth = doc.internal.pageSize.getWidth();
    const left = mm(14);
    const width = pageWidth - mm(28);
    const height = mm(registered ? VALIDATION_BLOCK_MM : VALIDATION_BLOCK_NO_CODE_MM);
    const textX = left + mm(5);

    doc.setDrawColor(200, 210, 222);
    doc.setFillColor(247, 249, 252);
    doc.setLineWidth(mm(0.3));
    doc.roundedRect(left, top, width, height, mm(2), mm(2), 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(30, 64, 107);
    doc.text('VALIDAÇÃO DO DOCUMENTO', textX, top + mm(6.5));

    if (!registered) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(90);
        doc.text('Código de validação indisponível no momento da emissão.', textX, top + mm(12));
        return;
    }

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(110);
    doc.text('Código de validação', textX, top + mm(12));

    doc.setFont('courier', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(20);
    doc.text(registered.code, textX, top + mm(17.5));

    const textWidth = width - mm(qrBase64 ? VALIDATION_QR_MM + 14 : 10);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(90);
    const consult = qrBase64
        ? `Consulte em ${validationAddress(registered.url)} ou escaneie o QR Code.`
        : `Consulte em ${validationAddress(registered.url)}.`;
    doc.text(doc.splitTextToSize(consult, textWidth)[0], textX, top + mm(22.5));
    doc.text(
        doc.splitTextToSize(`Emitido por ${companyName} em ${timestamp}.`, textWidth)[0],
        textX,
        top + mm(26.5),
    );

    if (qrBase64) {
        const size = mm(VALIDATION_QR_MM);
        doc.addImage(qrBase64, 'PNG', left + width - size - mm(4), top + (height - size) / 2, size, size);
    }
};

const drawCompactFooter = (
    doc: jsPDF,
    companyName: string,
    documentType: string,
    timestamp: string,
    code: string | null,
) => {
    const mm = (v: number) => mmToDocUnits(doc, v);
    const pageCount = doc.getNumberOfPages();
    for (let i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        const pageWidth = doc.internal.pageSize.getWidth();
        const pageHeight = doc.internal.pageSize.getHeight();
        const left = mm(14);
        const right = pageWidth - mm(14);
        const lineOne = pageHeight - mm(9.5);
        const lineTwo = pageHeight - mm(5.5);
        const sideWidth = pageWidth / 2 - mm(14) - mm(24);

        doc.setDrawColor(200);
        doc.setLineWidth(mm(0.3));
        doc.line(left, pageHeight - mm(14), right, pageHeight - mm(14));

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7);
        doc.setTextColor(120);
        doc.text(doc.splitTextToSize(`SV LOTES — ${documentType}`, sideWidth)[0], left, lineOne);
        doc.text(doc.splitTextToSize(companyName, sideWidth)[0], left, lineTwo);
        doc.text(`Emitido em: ${timestamp}`, pageWidth / 2, lineOne, { align: 'center' });
        if (code) doc.text(`Validação: ${code}`, pageWidth / 2, lineTwo, { align: 'center' });
        doc.text(`Página ${i} de ${pageCount}`, right, lineOne, { align: 'right' });
    }
};

export const addProfessionalFooterAndSignature = async (
    doc: jsPDF, 
    companyName: string, 
    documentType: string,
    reference?: DocumentValidationReference,
    placement?: DocumentValidationPlacement,
) => {
    const pageCount = doc.internal.getNumberOfPages();
    const timestamp = new Date().toLocaleString('pt-BR');
    const registered = await registerDocumentValidation(documentType, reference);
    rememberDocumentValidation(doc, registered);
    const hash = registered?.code ?? null;

    let qrBase64 = null;
    if (registered) {
        try {
            qrBase64 = await QRCode.toDataURL(registered.url, { margin: 1, width: 256 });
            console.log("PDF_QRCODE_GENERATED");
        } catch(err) {
            console.error("Erro QR Code", err);
        }
    } else {
        console.warn("[PDF] código de validação não registrado; documento sai sem QR");
    }

    if (placement) {
        doc.setPage(pageCount);
        const mm = (v: number) => mmToDocUnits(doc, v);
        const blockHeight = mm(registered ? VALIDATION_BLOCK_MM : VALIDATION_BLOCK_NO_CODE_MM);
        const limit = doc.internal.pageSize.getHeight() - mm(FOOTER_RESERVED_MM);
        let top = placement.contentEndY + mm(VALIDATION_GAP_MM);
        if (top + blockHeight > limit) {
            doc.addPage();
            top = mm(16);
        }
        drawValidationBlock(doc, top, companyName, timestamp, registered, qrBase64);
        drawCompactFooter(doc, companyName, documentType, timestamp, hash);
        return;
    }

    // Add Signature Block on the last page
    doc.setPage(pageCount);
    
    // Check if there's space on last page. If not, add new page.
    // Usually jsPDF gives us y coordinate, but since we are modifying an existing doc, we'll try to guess or just append
    // For simplicity, we just add a small box at the bottom before the footer if space allows, or right above the footer margin.
    
    // Let's add a new page specifically for the signature to ensure it looks clean, OR put it at the bottom.
    // It's safer to put it on a new page if the previous page is full, but we'll just add a new page for the Digital Signature block.
    doc.addPage();
    const newPageCount = doc.internal.getNumberOfPages();
    doc.setPage(newPageCount);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(41, 128, 185);
    doc.text("DOCUMENTO GERADO DIGITALMENTE", 14, 40);
    
    doc.setFontSize(10);
    doc.setTextColor(0);
    doc.text("SV LOTES — Gestão Imobiliária", 14, 50);
    
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.text(`Responsável: ${companyName}`, 14, 60);
    doc.text(`Data/Hora: ${timestamp}`, 14, 65);
    if (hash) {
        doc.text(`Código de Validação: ${hash}`, 14, 70);
        doc.text("Escaneie para validar este relatório", 14, 76);
    } else {
        doc.text("Código de validação indisponível no momento da emissão.", 14, 70);
    }
    
    if (hash && qrBase64) {
        const pageWidth = doc.internal.pageSize.getWidth();
        doc.addImage(qrBase64, 'PNG', pageWidth - 52, 38, 38, 38);
    }
    console.log("PDF_DIGITAL_SIGNATURE_CREATED");

    // Add Footer to ALL pages
    const finalPageCount = doc.internal.getNumberOfPages();
    for (let i = 1; i <= finalPageCount; i++) {
        doc.setPage(i);
        const pageWidth = doc.internal.pageSize.getWidth();
        const pageHeight = doc.internal.pageSize.getHeight();
        
        doc.setDrawColor(200);
        doc.setLineWidth(0.5);
        doc.line(14, pageHeight - 15, pageWidth - 14, pageHeight - 15);
        
        doc.setFontSize(7);
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(150);
        
        doc.text("SV LOTES — Gestão Imobiliária Inteligente", 14, pageHeight - 10);
        doc.text(companyName, 14, pageHeight - 6);
        
        doc.text(`Emitido em: ${timestamp}`, pageWidth / 2, pageHeight - 10, { align: 'center' });
        
        doc.text(`Página ${i} de ${finalPageCount}`, pageWidth - 14, pageHeight - 10, { align: 'right' });
        console.log("PDF_PAGE_NUMBER_RENDERED");
    }
    
    console.log("PDF_FOOTER_RENDERED");
};
