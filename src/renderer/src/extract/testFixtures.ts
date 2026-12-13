// Synthetic PDF and DOCX files for the extraction tests. Everything is generated here, in code: the
// tests never read real teaching material (plan, risk 3). Test-only; nothing in the app imports it.

import { crc32 } from 'node:zlib';

// ---------------------------------------------------------------------------------------------- PDF

export interface PdfText {
  text: string;
  x: number;
  y: number;
  size: number;
  bold?: boolean;
}

/** One page of a synthetic PDF (612 × 792 pt). An empty array makes a page with no text (like a scan). */
export type PdfPage = PdfText[];

/** Characters outside Latin-1 that WinAnsiEncoding has, by their code there. */
const WIN_ANSI: Record<string, string> = { '•': '\x95', '–': '\x96', '—': '\x97', '‘': '\x91', '’': '\x92', '“': '\x93', '”': '\x94', '€': '\x80' };

function pdfString(s: string): string {
  s = s.replace(/[•–—‘’“”€]/g, (c) => WIN_ANSI[c]);
  return '(' + s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)') + ')';
}

/** Minimal valid PDF 1.4 with the standard Helvetica fonts (WinAnsi text only). */
export function makePdf(pages: PdfPage[]): Uint8Array {
  const objects: string[] = [];
  // 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, then (page, contents) pairs.
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((items, i) => {
    const pageId = pageIds[i];
    const stream = items
      .map((t) => `BT /${t.bold ? 'F2' : 'F1'} ${t.size} Tf ${t.x} ${t.y} Td ${pdfString(t.text)} Tj ET`)
      .join('\n');
    objects[pageId] =
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

// --------------------------------------------------------------------------------------------- DOCX

/** ZIP with stored (uncompressed) entries: enough for a DOCX. */
export function makeZip(files: Record<string, string>): Uint8Array {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const crc = crc32(data) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(0, 8); // stored
    head.writeUInt32LE(0, 10); // time/date
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    local.push(head, nameBuf, data);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(0, 10);
    dir.writeUInt32LE(0, 12);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += head.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, centralBuf, end]));
}

export type DocxBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'para'; text: string; bold?: boolean }
  | { type: 'bullet'; text: string; level?: number }
  | { type: 'number'; text: string }
  | { type: 'table'; rows: string[][] };

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const run = (text: string, bold = false) =>
  `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;

function docxBody(blocks: DocxBlock[]): string {
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'heading':
          return `<w:p><w:pPr><w:pStyle w:val="Heading${b.level}"/></w:pPr>${run(b.text)}</w:p>`;
        case 'para':
          return `<w:p>${run(b.text, b.bold)}</w:p>`;
        case 'bullet':
          return `<w:p><w:pPr><w:numPr><w:ilvl w:val="${b.level ?? 0}"/><w:numId w:val="1"/></w:numPr></w:pPr>${run(b.text)}</w:p>`;
        case 'number':
          return `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>${run(b.text)}</w:p>`;
        case 'table':
          return (
            '<w:tbl>' +
            b.rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join('')}</w:tr>`).join('') +
            '</w:tbl>'
          );
      }
    })
    .join('');
}

/** Minimal DOCX (Word 2007+) with headings, paragraphs, bullet/numbered lists and tables. */
export function makeDocx(blocks: DocxBlock[]): Uint8Array {
  const headingStyles = [1, 2, 3]
    .map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/></w:style>`)
    .join('');
  const lvl = (ilvl: number, fmt: string) =>
    `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${fmt === 'bullet' ? '•' : `%${ilvl + 1}.`}"/></w:lvl>`;
  return makeZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
    'word/_rels/document.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
      '</Relationships>',
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}>${headingStyles}</w:styles>`,
    'word/numbering.xml':
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W}>` +
      `<w:abstractNum w:abstractNumId="0">${lvl(0, 'bullet')}${lvl(1, 'bullet')}</w:abstractNum>` +
      `<w:abstractNum w:abstractNumId="1">${lvl(0, 'decimal')}</w:abstractNum>` +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>' +
      '</w:numbering>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${docxBody(blocks)}</w:body></w:document>`,
  });
}

// ------------------------------------------------------------------------------- two-column pages

/**
 * A page like the PDF LinkedIn exports: left sidebar (Contact, Top Skills, Languages) and the main
 * column on the right (name, headline, Summary, Experience), with a centered page footer. Invented
 * person and data. Sidebar and main baselines do not line up, as in the real file.
 */
export function twoColumnCvPage(): PdfPage {
  const side = (text: string, y: number, size = 10, bold = false): PdfText => ({ text, x: 30, y, size, bold });
  const main = (text: string, y: number, size = 10.5, bold = false): PdfText => ({ text, x: 220, y, size, bold });
  return [
    side('Contact', 740, 13, true),
    side('ana.ficticia@example.com', 722),
    side('www.example.com/in/ana-ficticia', 708),
    side('Top Skills', 676, 13, true),
    side('TypeScript', 658),
    side('Node.js', 644),
    side('PostgreSQL', 630),
    side('Languages', 598, 13, true),
    side('English (Professional Working)', 580),
    side('Portuguese (Native or Bilingual)', 566),

    main('Ana Ficticia', 735, 26),
    main('Backend Developer at Example Corp | Node.js | TypeScript', 712, 12),
    main('Sao Paulo, Brazil', 696),
    main('Summary', 664, 15.75),
    main('Backend developer with eight years building APIs and data', 646),
    main('pipelines for fictional retail and payment companies. I like', 632),
    main('clear contracts, small services and well-tested code.', 618),
    main('Experience', 588, 15.75),
    main('Example Corp', 568, 12),
    main('Senior Backend Developer', 552),
    main('January 2021 - Present (3 years)', 538),
    main('• Built payment APIs in Node.js', 522),
    main('• Led a team of four engineers', 508),
    main('Sample Labs', 482, 12),
    main('Backend Developer', 466),
    main('March 2018 - December 2020', 452),
    main('• Migrated reports to PostgreSQL', 436),

    { text: 'Page 1 of 1', x: 280, y: 30, size: 9 },
  ];
}

/** The LinkedIn-like two-column page as a PDF file (for a manual check in the browser). */
export function twoColumnCvPdf(): Uint8Array {
  return makePdf([twoColumnCvPage()]);
}

/** A CV with the sidebar on the RIGHT and a full-width contact line under the name. Invented data. */
export function rightSidebarCvPage(): PdfPage {
  const main = (text: string, y: number, size = 10.5, bold = false): PdfText => ({ text, x: 50, y, size, bold });
  const side = (text: string, y: number, size = 10, bold = false): PdfText => ({ text, x: 430, y, size, bold });
  return [
    { text: 'Bruno Exemplo', x: 50, y: 740, size: 24, bold: true },
    { text: 'Data Analyst | bruno.exemplo@example.com | +00 00 0000-0000 | Curitiba, Brazil | github.com/bexemplo', x: 50, y: 716, size: 10.5 },

    main('PROFILE', 684, 11, true),
    main('Data analyst who turns messy spreadsheets into dashboards', 668),
    main('that teams actually read. Comfortable with SQL, Python and', 654),
    main('explaining numbers to people who do not like numbers.', 640),
    main('EXPERIENCE', 610, 11, true),
    main('Data Analyst - Fictional Foods (2020 - now)', 594),
    main('• Cut the weekly report from two days to two hours', 578),
    main('• Built the sales dashboard used by 40 stores', 564),
    main('Junior Analyst - Sample Bank (2018 - 2020)', 540),
    main('• Cleaned and documented the customer tables', 524),

    side('SKILLS', 680, 11, true),
    side('SQL Server', 663),
    side('Python', 649),
    side('Power BI', 635),
    side('LANGUAGES', 603, 11, true),
    side('English - B2', 586),
    side('Spanish - A2', 572),
  ];
}

/** A real two-column table: both cells on every row. Must stay a table. */
export function twoColumnTablePage(): PdfPage {
  const rows: [string, string][] = [
    ['Question', 'What it checks'],
    ['Tell me about yourself', 'Summary and focus'],
    ['Why this company?', 'Research and motivation'],
    ['A conflict at work', 'Collaboration'],
    ['A project you are proud of', 'Ownership and impact'],
    ['Your biggest mistake', 'Self-awareness'],
    ['Where in five years?', 'Ambition and fit'],
    ['Questions for us?', 'Curiosity'],
  ];
  return [
    { text: 'Common Questions', x: 60, y: 730, size: 22, bold: true },
    ...rows.flatMap(([a, b], i): PdfText[] => [
      { text: a, x: 60, y: 690 - i * 20, size: 12, bold: i === 0 },
      { text: b, x: 320, y: 690 - i * 20, size: 12, bold: i === 0 },
    ]),
  ];
}

// ------------------------------------------------------------------------------- job postings

/** A synthetic posting as a one-page PDF: big headings and bullet lists. */
export function syntheticJobPdf(): Uint8Array {
  let y = 740;
  const line = (text: string, size = 11, gap = 22) => {
    const item = { text, x: 72, y, size, bold: size > 11 };
    y -= gap;
    return item;
  };
  return makePdf([
    [
      line('Backend Developer (synthetic)', 22, 40),
      line('Synthetic Widgets Ltd. builds pretend widgets for practice.', 11, 36),
      line('Requirements', 16, 28),
      line('• 3+ years with Node.js'),
      line('• Experience with PostgreSQL'),
      line('• Writing automated tests', 11, 36),
      line('Nice to have', 16, 28),
      line('• Kafka or another message queue', 11, 36),
      line('Benefits', 16, 28),
      line('• Remote work'),
    ],
  ]);
}

export function syntheticJobDocx(): Uint8Array {
  return makeDocx([
    { type: 'heading', level: 1, text: 'Data Engineer (synthetic)' },
    { type: 'para', text: 'Synthetic Data Co. moves pretend data.' },
    { type: 'heading', level: 2, text: 'Requirements' },
    { type: 'bullet', text: 'Python and SQL' },
    { type: 'bullet', text: 'Go' },
    { type: 'heading', level: 2, text: 'Nice to have' },
    { type: 'bullet', text: 'Airflow' },
    { type: 'heading', level: 2, text: 'Benefits' },
    { type: 'bullet', text: 'Gym pass' },
  ]);
}
