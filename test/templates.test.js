"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const sharp = require("sharp");

const templatesDirectory = path.join(__dirname, "..", "assets", "templates");

test("public export templates are blank and program documents use generic placeholders", async () => {
  const eclass = new ExcelJS.Workbook();
  await eclass.xlsx.readFile(path.join(templatesDirectory, "E-CLASS.xlsx"));
  const eclassSheet = eclass.getWorksheet("TERM 1");
  assert.ok(eclassSheet);
  for (const [firstRow, lastRow] of [[18, 77], [79, 138]]) {
    for (let rowNumber = firstRow; rowNumber <= lastRow; rowNumber += 1) {
      for (let column = 2; column <= 30; column += 1) {
        assert.equal(eclassSheet.getCell(rowNumber, column).value, null);
      }
    }
  }

  const rma = new ExcelJS.Workbook();
  await rma.xlsx.readFile(path.join(templatesDirectory, "RMA TEMP.xlsx"));
  const rmaSheet = rma.getWorksheet("RMAKS2 Scoresheet");
  assert.ok(rmaSheet);
  for (let rowNumber = 10; rowNumber <= 109; rowNumber += 1) {
    for (let column = 1; column <= 73; column += 1) {
      const value = rmaSheet.getCell(rowNumber, column).value;
      assert.ok(
        value === null || (value && typeof value === "object"
          && ("formula" in value || "sharedFormula" in value)),
        `RMA entry cell ${rowNumber}:${column} must be empty or a formula`,
      );
    }
  }

  for (const [name, expectedMarker] of [
    ["CLASS PROGRAM.docx", "TEACHER NAME"],
    ["TEACHER'S PROGRAM.docx", "SCHOOL HEAD NAME"],
  ]) {
    const archive = await JSZip.loadAsync(await fs.readFile(path.join(templatesDirectory, name)));
    const coreProperties = await archive.file("docProps/core.xml").async("string");
    assert.doesNotMatch(coreProperties, /<(?:dc:creator|cp:lastModifiedBy|cp:revision|dcterms:created|dcterms:modified)\b/);
    const document = await archive.file("word/document.xml").async("string");
    assert.ok(document.includes(expectedMarker));
    const photo = await archive.file("word/media/image1.jpg").async("nodebuffer");
    const photoStats = await sharp(photo).stats();
    assert.ok(photoStats.channels.every((channel) => channel.mean > 250));
  }
});
