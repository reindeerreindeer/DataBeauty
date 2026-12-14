(function exposeReportWord(root) {
  "use strict";

  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const packageRelationships = "http://schemas.openxmlformats.org/package/2006/relationships";
  const officeRelationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const drawingNamespace = "http://schemas.openxmlformats.org/drawingml/2006/main";
  const pictureNamespace = "http://schemas.openxmlformats.org/drawingml/2006/picture";
  const placementNamespace = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
  const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const pageWidth = 11906;
  const horizontalMargin = 1080;
  const contentWidth = pageWidth - 2 * horizontalMargin;
  const encoder = new TextEncoder();
  const checksumTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    return value;
  });

  function xml(value) {
    return String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").replace(/[&<>"']/g, (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]);
  }

  function run(value, bold = false) {
    const parts = String(value ?? "").split(/\r\n?|\n/).map((line) =>
      '<w:t xml:space="preserve">' + xml(line) + "</w:t>");
    return "<w:r>" + (bold ? "<w:rPr><w:b/><w:bCs/></w:rPr>" : "") + parts.join("<w:br/>") + "</w:r>";
  }

  function paragraph(value, style = "Normal") {
    return '<w:p><w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' + run(value) + "</w:p>";
  }

  function displayDate(value) {
    if (value === undefined || value === null || value === "") return "";
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      timeZone: "Asia/Shanghai", hourCycle: "h23"
    }).format(date) + "（北京时间）";
  }

  function cellWidths(headers, rows) {
    const length = (value) => Math.min(26, [...String(value ?? "")].length);
    const preference = headers.map((value, index) => {
      let size = Math.max(5, length(value));
      for (const row of rows.slice(0, 50)) size = Math.max(size, length(row[index]));
      return size;
    });
    const minimum = Math.min(1000, Math.floor(contentWidth / headers.length / 1.5));
    const available = contentWidth - minimum * headers.length;
    const sum = preference.reduce((total, value) => total + value, 0);
    const widths = preference.map((value) => minimum + Math.floor(available * value / sum));
    widths[widths.length - 1] += contentWidth - widths.reduce((total, value) => total + value, 0);
    return widths;
  }

  function diagnosticTable(table) {
    const headers = Array.isArray(table.headers) ? table.headers : [];
    const rows = Array.isArray(table.rows) ? table.rows : [];
    if (!headers.length) return "";
    const widths = cellWidths(headers, rows);
    const borders = ["top", "left", "bottom", "right", "insideH", "insideV"].map((side) =>
      "<w:" + side + ' w:val="single" w:sz="4" w:color="D9D9D9"/>').join("");
    const padding = ["top", "left", "bottom", "right"].map((side) =>
      "<w:" + side + ' w:w="' + (side === "top" || side === "bottom" ? 90 : 124) + '" w:type="dxa"/>').join("");
    const widthGrid = widths.map((width) => '<w:gridCol w:w="' + width + '"/>').join("");
    function rowXml(values, isHeading, index) {
      const fill = isHeading ? "DFEDF8" : index % 2 ? "F7FAFC" : "FFFFFF";
      const properties = isHeading ? "<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>" : "<w:trPr><w:cantSplit/></w:trPr>";
      const cells = widths.map((width, column) => {
        const value = values[column] ?? "";
        const numeric = !isHeading && /^-?[\d,.]+(?:%|\s(?:s|Hz|MB))?$/.test(String(value).trim());
        return '<w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/><w:shd w:val="clear" w:fill="' + fill +
          '"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:pStyle w:val="TableText"/>' +
          (isHeading ? "<w:keepNext/>" : numeric ? '<w:jc w:val="center"/>' : "") +
          "</w:pPr>" + run(value, isHeading) + "</w:p></w:tc>";
      }).join("");
      return "<w:tr>" + properties + cells + "</w:tr>";
    }
    const caption = table.caption ? paragraph(table.caption, "TableCaption") : "";
    return caption + '<w:tbl><w:tblPr><w:tblW w:w="' + contentWidth + '" w:type="dxa"/><w:tblBorders>' + borders +
      '</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar>' + padding +
      "</w:tblCellMar></w:tblPr><w:tblGrid>" + widthGrid + "</w:tblGrid>" +
      rowXml(headers, true, 0) + rows.map((row, index) => rowXml(row, false, index)).join("") + "</w:tbl>";
  }

  function collectImages(report) {
    const images = [];
    for (const section of report.sections || []) for (const chart of section.charts || []) {
      const match = /^data:image\/png;base64,([\w+/=]+)$/.exec(chart.dataUrl || "");
      if (!match) continue;
      let bytes;
      try { bytes = Uint8Array.from(atob(match[1]), (character) => character.charCodeAt(0)); }
      catch { continue; }
      if (bytes.length < 33 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) continue;
      const view = new DataView(bytes.buffer);
      const width = view.getUint32(16), height = view.getUint32(20);
      if (!width || !height) continue;
      const ratio = Math.min(contentWidth * 635 / width, 3200000 / height);
      const index = images.length + 1;
      images.push({ section, bytes, title: chart.title || "诊断图表", index, relationship: "rId" + (index + 1),
        target: "media/chart-" + index + ".png", cx: Math.round(width * ratio), cy: Math.round(height * ratio) });
    }
    return images;
  }

  function diagnosticFigure(figure) {
    const title = xml(figure.title);
    const size = ' cx="' + figure.cx + '" cy="' + figure.cy + '"';
    return paragraph(figure.title, "TableCaption") +
      '<w:p><w:pPr><w:keepLines/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
      '<wp:extent' + size + '/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="' + figure.index + '" name="图表 ' +
      figure.index + '" descr="' + title + '"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
      '<a:graphic><a:graphicData uri="' + pictureNamespace + '"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="' + title +
      '"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="' + figure.relationship + '"/>' +
      '<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext' + size +
      '/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>' +
      "</wp:inline></w:drawing></w:r></w:p>";
  }

  function documentXml(report, images) {
    const body = [
      paragraph(report.title || "DataBeauty 数据诊断报告", "Title"),
      ...(report.generatedAt ? [paragraph("生成时间 " + displayDate(report.generatedAt), "Subtitle")] : [])
    ];
    for (const section of report.sections || []) {
      if (section.heading) body.push(paragraph(section.heading, "Heading1"));
      const overview = section.overview;
      if (overview) {
        body.push(paragraph("优先级总览", "Heading2"));
        if (overview.total) body.push(paragraph(overview.summary, "Emphasis"));
        body.push(paragraph(overview.note));
        for (const item of overview.items) {
          body.push(paragraph(item.label + " · " + item.heading + " · " + item.title, "Emphasis"));
          body.push(paragraph(item.evidence, "Assessment"));
          if (item.action) body.push(paragraph("下一步　" + item.action, "Assessment"));
        }
      }
      for (const text of section.paragraphs || []) body.push(paragraph(text));
      for (const item of section.assessments || []) {
        body.push(paragraph(item.label + " · " + item.title, "Heading2"));
        for (const [field, label] of [["evidence", "实测依据"], ["impact", "影响范围"], ["possible", "可能解释"],
          ["action", "核验步骤"], ["check", "复核标准"]]) {
          if (item[field]) body.push('<w:p><w:pPr><w:pStyle w:val="Assessment"/><w:keepLines/></w:pPr>' +
            run(label + "　", true) + run(item[field]) + "</w:p>");
        }
      }
      if (section.findings?.length) {
        body.push(paragraph("诊断发现", "TableCaption"));
        for (const text of section.findings) body.push(paragraph("• " + text));
      }
      for (const table of section.tables || []) body.push(diagnosticTable(table));
      for (const image of images) if (image.section === section) body.push(diagnosticFigure(image));
      if (section.suggestions?.length) {
        body.push(paragraph("处理建议", "TableCaption"));
        for (const text of section.suggestions) body.push(paragraph("• " + text));
      }
    }
    const page = '<w:sectPr><w:pgSz w:w="' + pageWidth + '" w:h="16838"/><w:pgMar w:top="1120" w:right="' +
      horizontalMargin + '" w:bottom="1120" w:left="' + horizontalMargin +
      '" w:header="460" w:footer="460" w:gutter="0"/></w:sectPr>';
    return declaration + '<w:document xmlns:w="' + wordNamespace + '" xmlns:r="' + officeRelationships + '" xmlns:a="' + drawingNamespace +
      '" xmlns:wp="' + placementNamespace + '" xmlns:pic="' + pictureNamespace + '"><w:body>' + body.join("") + page + "</w:body></w:document>";
  }

  function documentStyles() {
    const baseFont = '<w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Microsoft YaHei"/>';
    const spacing = (before, after) => '<w:spacing w:before="' + before + '" w:after="' + after +
      '" w:line="310" w:lineRule="auto"/>';
    const style = (id, name, size, props = "", bold = false, isDefault = false) =>
      '<w:style w:type="paragraph" w:styleId="' + id + '"' + (isDefault ? ' w:default="1"' : "") + '><w:name w:val="' +
      name + '"/>' + (isDefault ? "" : '<w:basedOn w:val="Normal"/>') + "<w:qFormat/><w:pPr>" + props +
      "</w:pPr><w:rPr>" + baseFont + (bold ? "<w:b/><w:bCs/>" : "") + '<w:color w:val="000000"/><w:sz w:val="' +
      size + '"/><w:szCs w:val="' + size + '"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:style>';
    return declaration + '<w:styles xmlns:w="' + wordNamespace + '">' +
      style("Normal", "Normal", 22, spacing(0, 120), false, true) +
      style("Title", "Title", 42, "<w:keepNext/>" + spacing(0, 220), true) +
      style("Subtitle", "Subtitle", 20, "<w:keepNext/>" + spacing(0, 210)) +
      style("Heading1", "heading 1", 28, "<w:keepNext/><w:keepLines/>" + spacing(245, 105) + '<w:outlineLvl w:val="0"/>', true) +
      style("Heading2", "heading 2", 24, "<w:keepNext/><w:keepLines/>" + spacing(200, 85) + '<w:outlineLvl w:val="1"/>', true) +
      style("Emphasis", "Overview counts", 22, "<w:keepNext/>" + spacing(60, 80), true) +
      style("Assessment", "Assessment", 21, spacing(0, 65)) +
      style("TableCaption", "Table Caption", 21, "<w:keepNext/>" + spacing(160, 70), true) +
      style("TableText", "Table Text", 20, spacing(0, 0)) + "</w:styles>";
  }

  function checksum(bytes) {
    let result = 0xffffffff;
    for (const value of bytes) result = (result >>> 8) ^ checksumTable[(result ^ value) & 0xff];
    return (result ^ 0xffffffff) >>> 0;
  }

  // Write ZIP members uncompressed so this module can run in a browser without a compression package.
  function storedZip(parts) {
    const local = [];
    const central = [];
    let total = 0;
    let centralSize = 0;
    for (const [path, contents] of parts) {
      const filename = encoder.encode(path);
      const data = typeof contents === "string" ? encoder.encode(contents) : contents;
      const crc = checksum(data);
      const header = new DataView(new ArrayBuffer(30));
      header.setUint32(0, 0x04034b50, true);
      header.setUint16(4, 20, true);
      header.setUint16(6, 0x0800, true);
      header.setUint16(12, 33, true);
      header.setUint32(14, crc, true);
      header.setUint32(18, data.length, true);
      header.setUint32(22, data.length, true);
      header.setUint16(26, filename.length, true);
      local.push(header.buffer, filename, data);

      const directory = new DataView(new ArrayBuffer(46));
      directory.setUint32(0, 0x02014b50, true);
      directory.setUint16(4, 20, true);
      directory.setUint16(6, 20, true);
      directory.setUint16(8, 0x0800, true);
      directory.setUint16(14, 33, true);
      directory.setUint32(16, crc, true);
      directory.setUint32(20, data.length, true);
      directory.setUint32(24, data.length, true);
      directory.setUint16(28, filename.length, true);
      directory.setUint32(42, total, true);
      central.push(directory.buffer, filename);
      total += header.byteLength + filename.length + data.length;
      centralSize += directory.byteLength + filename.length;
    }
    const finish = new DataView(new ArrayBuffer(22));
    finish.setUint32(0, 0x06054b50, true);
    finish.setUint16(8, parts.length, true);
    finish.setUint16(10, parts.length, true);
    finish.setUint32(12, centralSize, true);
    finish.setUint32(16, total, true);
    return new Blob([...local, ...central, finish.buffer], { type: docxType });
  }

  function createWord(report) {
    const images = collectImages(report);
    const contentTypes = declaration + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      (images.length ? '<Default Extension="png" ContentType="image/png"/>' : "") +
      '<Override PartName="/word/document.xml" ContentType="' + docxType + '.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      "</Types>";
    const relationships = (entries) => declaration + '<Relationships xmlns="' + packageRelationships + '">' + entries.map(([id, kind, target]) =>
      '<Relationship Id="' + id + '" Type="' + officeRelationships + "/" + kind + '" Target="' + target + '"/>').join("") + "</Relationships>";
    return storedZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", relationships([["rId1", "officeDocument", "word/document.xml"]])],
      ["word/document.xml", documentXml(report, images)],
      ["word/styles.xml", documentStyles()],
      ["word/_rels/document.xml.rels", relationships([["rId1", "styles", "styles.xml"], ...images.map((item) => [item.relationship, "image", item.target])])],
      ...images.map((item) => ["word/" + item.target, item.bytes])
    ]);
  }

  const api = { createWord };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DataBeautyReportWord = api;
})(globalThis);
