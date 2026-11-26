// Regenerates samples/sample.pdf (a tiny two-page PDF with correct xref
// offsets). Run: node scripts/make-samples.mjs
import { writeFileSync } from "node:fs";

const page = (lines) =>
	["BT", "/F1 28 Tf", "72 700 Td", ...lines.flatMap(([size, text], index) => [
		index === 0 ? "" : `/F1 ${size} Tf 0 -${size + 16} Td`,
		`(${text}) Tj`,
	]), "ET", "0 0.78 0.33 rg", "72 560 468 6 re f"].filter(Boolean).join("\n");

const contents = [
	page([[28, "verTerm sample PDF"], [14, "Page 1 of 2 - rendered by pdf.js inside verTerm."], [14, "If you can read this, PDF preview works."]]),
	page([[28, "Second page"], [14, "Scroll, zoom with + / -, or fit to width."]]),
];

const objects = [
	"<< /Type /Catalog /Pages 2 0 R >>",
	"<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
	"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
	`<< /Length ${contents[0].length} >>\nstream\n${contents[0]}\nendstream`,
	"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
	`<< /Length ${contents[1].length} >>\nstream\n${contents[1]}\nendstream`,
	"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
];

let pdf = "%PDF-1.4\n";
const offsets = objects.map((body, index) => {
	const offset = pdf.length;
	pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
	return offset;
});
const xref = pdf.length;
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

writeFileSync(new URL("../samples/sample.pdf", import.meta.url), pdf, "latin1");
console.log("wrote samples/sample.pdf");
