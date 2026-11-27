/**
 * Contract PDF generator.
 *
 * Renders a signed royalty contract row as a printable PDF, using the
 * terms_json snapshot stored at signing. The PDF is the formal/legal form
 * of the agreement; the in-app modal is just the aesthetic signing surface.
 *
 * The buffer is built in-memory (PDFs are ≲ 50 KB) and returned to the
 * caller as a single Buffer — keeps the HTTP layer simple (set
 * Content-Length, write, done) and avoids streaming back-pressure handling
 * for tiny payloads.
 */

const PDFDocument = require('pdfkit');

function fmtDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}

function buildPdfBuffer(contract, { designerLabel } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 72, bottom: 72, left: 72, right: 72 },
      info: {
        Title: 'Designer Royalty Agreement',
        Author: 'Mission Control',
        Subject: `Contract #${contract.id}`,
      },
    });

    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    let terms;
    try { terms = JSON.parse(contract.terms_json); }
    catch (e) {
      reject(new Error('contract terms are corrupted: ' + e.message));
      return;
    }

    // Header — title + identity + date.
    doc.font('Times-Bold').fontSize(20).text(terms.title || 'Designer Royalty Agreement', { align: 'center' });
    doc.moveDown(0.4);
    doc.font('Times-Roman').fontSize(10).fillColor('#555')
      .text(`Contract #${contract.id} · Template v${terms.version || '?'}`, { align: 'center' });
    doc.moveDown(1.2);

    // Parties block.
    const company = (terms.parties && terms.parties.company_name) || 'Mission Control';
    const designerRole = (terms.parties && terms.parties.designer_role) || 'Designer';
    doc.fillColor('#000').font('Times-Roman').fontSize(11);
    doc.text(`This Designer Royalty Agreement (the "Agreement") is entered into by and between ${company} (the "Company") and ${designerLabel || contract.signed_name} (the "${designerRole}") as of ${fmtDate(contract.signed_at)}.`, {
      align: 'justify',
      lineGap: 2,
    });
    doc.moveDown(1);

    // Sections — title + paragraphs. body entries can be paragraphs or
    // bullet-style lines; we render anything starting with two spaces +
    // bullet/letter as an indented continuation.
    for (const section of (terms.sections || [])) {
      if (doc.y > doc.page.height - 150) doc.addPage();
      doc.font('Times-Bold').fontSize(12).fillColor('#000').text(section.heading);
      doc.moveDown(0.35);
      doc.font('Times-Roman').fontSize(11).fillColor('#000');
      for (const para of (section.body || [])) {
        // Lines that begin with whitespace render as an indented block (used
        // for sub-clauses like "  (a) ..."). Everything else is a normal
        // paragraph with justified alignment.
        const isIndented = /^\s+\S/.test(para);
        if (isIndented) {
          doc.text(para.trimEnd(), { indent: 18, lineGap: 2 });
        } else {
          doc.text(para, { align: 'justify', lineGap: 2 });
        }
        doc.moveDown(0.45);
      }
      doc.moveDown(0.4);
    }

    // Signature block — guaranteed to start on a fresh region; if there's
    // less than ~150pt of room left, push it to the next page so the
    // signature isn't orphaned.
    if (doc.y > doc.page.height - 180) doc.addPage();
    doc.moveDown(1);
    doc.font('Times-Bold').fontSize(12).text('Signature');
    doc.moveDown(0.4);
    doc.font('Times-Roman').fontSize(11);
    doc.text('Designer (typed name as electronic signature):');
    doc.moveDown(0.2);
    doc.font('Times-Italic').fontSize(14).fillColor('#000').text(contract.signed_name);
    doc.moveDown(0.4);
    doc.font('Times-Roman').fontSize(10).fillColor('#444');
    doc.text(`Signed on ${fmtDate(contract.signed_at)} (${new Date(contract.signed_at).toISOString()})`);
    if (contract.term_start_at) {
      doc.text(`Term started on ${fmtDate(contract.term_start_at)} (product listed for sale).`);
    } else {
      doc.text('Term has not yet started — royalty schedule begins on the listing date of the resulting product.');
    }
    doc.moveDown(0.6);

    // Footer.
    doc.font('Times-Roman').fontSize(9).fillColor('#888').text(
      `${company} · Contract #${contract.id} · Generated ${fmtDate(Date.now())}`,
      { align: 'center' }
    );

    doc.end();
  });
}

module.exports = { buildPdfBuffer };
