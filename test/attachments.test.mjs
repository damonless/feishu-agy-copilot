import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  DEFAULT_MAX_ZIP_ENTRY_BYTES,
  extractXlsxPreview,
  extractTextPreview,
  extractAttachmentPreview,
  extractAttachmentPreviews,
} from '../src/lark/attachments.mjs';

function buildSyntheticZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const {
    name,
    data,
    deflate = true,
    declaredUncompressedSize,
    localUncompressedSize,
  } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const method = deflate ? 8 : 0;
    const compBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const cdUncompSize = declaredUncompressedSize ?? rawBuf.length;
    const lhUncompSize = localUncompressedSize ?? cdUncompSize;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(lhUncompSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0x0800, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(compBuf.length, 20);
    cdHeader.writeUInt32LE(cdUncompSize, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractXlsxPreview parses stored and deflated entries, sharedStrings, inlineStr, entities, and sheets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-xlsx-'));
  try {
    const xlsxPath = path.join(dir, 'sample.xlsx');
    const zipBuf = buildSyntheticZip([
      {
        name: 'xl/workbook.xml',
        deflate: false,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <sheets>
              <sheet name="故障统计 &amp; 参数" sheetId="1" r:id="rId1"/>
              <sheet name="第二页" sheetId="2" r:id="rId2"/>
            </sheets>
          </workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <Relationships>
            <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
            <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/>
          </Relationships>`,
      },
      {
        name: 'xl/sharedStrings.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <sst>
            <si><t>型号</t></si>
            <si><r><t>描述&lt;A&amp;B&gt;</t></r><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></si>
            <si><t>E03&#32;&#x4E2D;&#x6587;</t></si>
          </sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <worksheet>
            <sheetData>
              <row r="1">
                <c r="A1" t="s"><v>0</v></c>
                <c r="B1" t="s"><v>1</v></c>
                <c r="D1" t="inlineStr"><is><t>是否触发|告警</t></is></c>
              </row>
              <row r="2">
                <c r="A2" t="str"><v>UPS-10K</v></c>
                <c r="B2" t="s"><v>2</v></c>
                <c r="C2"><v>42.5</v></c>
                <c r="D2" t="b"><v>1</v></c>
              </row>
            </sheetData>
          </worksheet>`,
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        deflate: false,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <worksheet><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>第二页表头</t></is></c></row>
          </sheetData></worksheet>`,
      },
    ]);
    fs.writeFileSync(xlsxPath, zipBuf);

    const preview = extractXlsxPreview(xlsxPath);
    assert.ok(preview.includes('### Sheet: 故障统计 & 参数'));
    assert.ok(preview.includes('| 型号 | 描述<A&B> |  | 是否触发\\|告警 |'));
    assert.ok(preview.includes('| UPS-10K | E03 中文 | 42.5 | TRUE |'));
    assert.equal(preview.includes('PHONETIC'), false);
    assert.ok(preview.includes('### Sheet: 第二页'));
    assert.ok(preview.includes('| 第二页表头 |'));

    const capped = extractXlsxPreview(xlsxPath, { maxSheets: 1, maxCols: 2, maxChars: 120 });
    assert.ok(capped.length <= 120);
    assert.ok(capped.includes('工作表共 2 个') || capped.includes('截断'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractXlsxPreview supports sheetN.xml fallback and real fixture xlsx if present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-xlsx-fb-'));
  try {
    const fbPath = path.join(dir, 'fallback.xlsx');
    const zipBuf = buildSyntheticZip([
      {
        name: 'xl/worksheets/sheet2.xml',
        deflate: true,
        data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>S2</t></is></c></row></sheetData></worksheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        deflate: true,
        data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>S1</t></is></c></row></sheetData></worksheet>',
      },
    ]);
    fs.writeFileSync(fbPath, zipBuf);
    const fbPreview = extractXlsxPreview(fbPath);
    assert.ok(fbPreview.indexOf('### Sheet: Sheet1') < fbPreview.indexOf('### Sheet: Sheet2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const realFixture = path.resolve(
    'data/resources/lark-im-resources/file_v3_0017n_44d30499-3eb7-4e76-9663-64e6a29239ag.xlsx'
  );
  if (fs.existsSync(realFixture)) {
    const out = extractXlsxPreview(realFixture, { maxChars: 4000 });
    assert.ok(out.length > 20);
    assert.ok(out.length <= 4000);
    assert.ok(out.includes('### Sheet:'));
  }
});

test('extractTextPreview reads code/csv/txt and performs head+tail truncation when oversized', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-txt-'));
  try {
    const smallFile = path.join(dir, 'sample.c');
    fs.writeFileSync(smallFile, 'int main(void) { return 0; }\n', 'utf8');
    assert.equal(extractTextPreview(smallFile), 'int main(void) { return 0; }\n');

    const bigFile = path.join(dir, 'big.log');
    const content = `HEAD_MARKER_${'X'.repeat(5000)}_TAIL_MARKER`;
    fs.writeFileSync(bigFile, content, 'utf8');
    const truncated = extractTextPreview(bigFile, { maxChars: 600 });
    assert.ok(truncated.length <= 600);
    assert.ok(truncated.startsWith('HEAD_MARKER_'));
    assert.ok(truncated.endsWith('_TAIL_MARKER'));
    assert.ok(truncated.includes('中间省略'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractAttachmentPreview & extractAttachmentPreviews handle large, image, xlsx, text, corrupt, and unsupported files safely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-att-'));
  try {
    const csvPath = path.join(dir, 'data.csv');
    fs.writeFileSync(csvPath, 'a,b\n1,2\n', 'utf8');

    const corruptXlsx = path.join(dir, 'broken.xlsx');
    fs.writeFileSync(corruptXlsx, 'not a zip', 'utf8');

    const pdfPath = path.join(dir, 'manual.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4', 'utf8');

    const { previews, warnings } = extractAttachmentPreviews(
      [
        {
          message_id: 'om_1',
          key: 'k_big',
          type: 'file',
          name: 'huge.xlsx',
          size_bytes: 20 * 1024 * 1024,
        },
        {
          message_id: 'om_2',
          key: 'k_img',
          type: 'image',
          local_path: path.join(dir, 'pic.png'),
          size_bytes: 1024,
        },
        {
          message_id: 'om_3',
          key: 'k_csv',
          type: 'file',
          local_path: csvPath,
        },
        {
          message_id: 'om_4',
          key: 'k_pdf',
          type: 'file',
          local_path: pdfPath,
        },
        {
          message_id: 'om_5',
          key: 'k_bad_xlsx',
          type: 'file',
          local_path: corruptXlsx,
        },
      ],
      { maxBytes: 15 * 1024 * 1024, maxChars: 1000 }
    );

    assert.equal(previews.length, 5);
    assert.equal(previews[0].status, 'skipped_large');
    assert.equal(previews[1].status, 'image');
    assert.equal(previews[2].status, 'previewed');
    assert.equal(previews[2].previewText, 'a,b\n1,2\n');
    assert.equal(previews[3].status, 'unsupported');
    assert.equal(previews[3].previewText, '');
    assert.equal(previews[4].status, 'error');
    assert.ok(warnings.some((w) => w.includes('huge.xlsx')));
    assert.ok(warnings.some((w) => w.includes('broken.xlsx')));

    const single = extractAttachmentPreview({ key: 'k_bin', name: 'dump.bin', size_bytes: 10 });
    assert.equal(single.status, 'unsupported');
    assert.ok(
      warnings.some((w) => w.includes('manual.pdf') && w.includes('PDF')),
      'unsupported PDF should produce actionable Chinese warning'
    );

    const xlsPreview = extractAttachmentPreview({ key: 'k_xls', name: 'legacy.xls', size_bytes: 100 });
    assert.equal(xlsPreview.status, 'unsupported');
    assert.match(xlsPreview.warning || '', /\.xls.*\.xlsx/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractXlsxPreview rejects oversized declared ZIP entries and actual ZIP bomb payloads via maxOutputLength', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-zipbomb-'));
  try {
    // 1. Central Directory declares uncompressed size > DEFAULT_MAX_ZIP_ENTRY_BYTES (32 MiB)
    const declaredHugePath = path.join(dir, 'declared-huge.xlsx');
    fs.writeFileSync(
      declaredHugePath,
      buildSyntheticZip([
        {
          name: 'xl/worksheets/sheet1.xml',
          deflate: true,
          data: '<worksheet><sheetData/></worksheet>',
          declaredUncompressedSize: DEFAULT_MAX_ZIP_ENTRY_BYTES + 1024,
        },
      ])
    );
    assert.throws(
      () => extractXlsxPreview(declaredHugePath),
      /declared uncompressed size.*exceeds limit/i
    );

    // 2. Spoofed tiny header sizes, but deflated payload inflates beyond DEFAULT_MAX_ZIP_ENTRY_BYTES (33 MiB)
    const bombPath = path.join(dir, 'bomb.xlsx');
    const bombPayload = Buffer.alloc(DEFAULT_MAX_ZIP_ENTRY_BYTES + 1024 * 1024, 0x41);
    fs.writeFileSync(
      bombPath,
      buildSyntheticZip([
        {
          name: 'xl/worksheets/sheet1.xml',
          deflate: true,
          data: bombPayload,
          declaredUncompressedSize: 128,
          localUncompressedSize: 128,
        },
      ])
    );
    assert.throws(
      () => extractXlsxPreview(bombPath),
      (err) => err?.code === 'ERR_BUFFER_TOO_LARGE' || /cannot create a buffer larger than|exceeds|maxOutputLength/i.test(String(err?.message || ''))
    );

    // 3. extractAttachmentPreview converts ZIP bomb error into safe error status + warning without crashing
    const res = extractAttachmentPreview({
      key: 'k_bomb',
      name: 'bomb.xlsx',
      local_path: bombPath,
    });
    assert.equal(res.status, 'error');
    assert.match(res.warning || '', /XLSX 解析失败/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
