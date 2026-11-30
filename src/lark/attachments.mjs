import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_MAX_BYTES = 15 * 1024 * 1024; // 15 MiB
const DEFAULT_MAX_CHARS = 4000;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MiB

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const TEXT_EXTENSIONS = new Set([
  '.csv',
  '.txt',
  '.log',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.json',
  '.md',
  '.xml',
  '.ini',
  '.cfg',
]);

function decodeXmlEntities(str) {
  if (typeof str !== 'string' || !str) return '';
  return str.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (entity) => {
    switch (entity) {
      case '&amp;':
        return '&';
      case '&lt;':
        return '<';
      case '&gt;':
        return '>';
      case '&quot;':
        return '"';
      case '&apos;':
        return "'";
      default: {
        if (entity.startsWith('&#x') || entity.startsWith('&#X')) {
          const cp = Number.parseInt(entity.slice(3, -1), 16);
          return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
        }
        const cp = Number.parseInt(entity.slice(2, -1), 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
      }
    }
  });
}

function parseXmlAttributes(attrText) {
  const attrs = {};
  if (typeof attrText !== 'string' || !attrText) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen <= buf.length) {
      return i;
    }
  }
  return -1;
}

function parseZipEntries(buf, { maxEntryBytes = DEFAULT_MAX_ZIP_ENTRY_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid ZIP buffer');
  }
  const effectiveMaxEntryBytes =
    typeof maxEntryBytes === 'number' && Number.isFinite(maxEntryBytes) && maxEntryBytes > 0
      ? Math.floor(maxEntryBytes)
      : DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > buf.length) {
    throw new Error('ZIP Central Directory exceeds buffer bounds');
  }

  const entries = new Map();
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries && pos + 46 <= cdOffset + cdSize; idx += 1) {
    const sig = buf.readUInt32LE(pos);
    if (sig !== 0x02014b50) {
      throw new Error('Invalid ZIP Central Directory header signature');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + fileNameLen;
    if (nameEnd > buf.length) break;
    const name = buf.subarray(pos + 46, nameEnd).toString('utf8');

    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLen + commentLen;
  }

  const readEntryBuffer = (entryName) => {
    const entry = entries.get(entryName);
    if (!entry) return null;
    if (entry.uncompressedSize > effectiveMaxEntryBytes) {
      throw new Error(
        `ZIP entry ${entryName} declared uncompressed size (${entry.uncompressedSize} bytes) exceeds limit (${effectiveMaxEntryBytes} bytes)`
      );
    }
    const lh = entry.localHeaderOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${entryName}`);
    }
    const lhUncompressedSize = buf.readUInt32LE(lh + 22);
    if (lhUncompressedSize > effectiveMaxEntryBytes) {
      throw new Error(
        `ZIP entry ${entryName} local header uncompressed size (${lhUncompressedSize} bytes) exceeds limit (${effectiveMaxEntryBytes} bytes)`
      );
    }
    const lfNameLen = buf.readUInt16LE(lh + 26);
    const lfExtraLen = buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Compressed entry exceeds buffer bounds for ${entryName}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) {
      if (compressed.length > effectiveMaxEntryBytes) {
        throw new Error(
          `ZIP entry ${entryName} size (${compressed.length} bytes) exceeds limit (${effectiveMaxEntryBytes} bytes)`
        );
      }
      return compressed;
    }
    if (entry.method === 8) {
      return zlib.inflateRawSync(compressed, { maxOutputLength: effectiveMaxEntryBytes });
    }
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entryName}`);
  };

  return { entries, readEntryBuffer };
}

function parseSharedStrings(xml) {
  const strings = [];
  if (!xml) return strings;
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch;
  while ((siMatch = siRe.exec(xml)) !== null) {
    // Strip phonetic ruby annotations (<rPh>...</rPh>) so CJK phonetic guides do not pollute cell values
    const siBody = siMatch[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tMatch;
    let combined = '';
    while ((tMatch = tRe.exec(siBody)) !== null) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function resolveWorkbookSheets(entries, readEntryBuffer) {
  const workbookBuf = readEntryBuffer('xl/workbook.xml');
  const relsBuf = readEntryBuffer('xl/_rels/workbook.xml.rels');

  const relMap = new Map();
  if (relsBuf) {
    const relsXml = relsBuf.toString('utf8');
    const relRe = /<Relationship\b([^>]*?)\/?>/g;
    let m;
    while ((m = relRe.exec(relsXml)) !== null) {
      const attrs = parseXmlAttributes(m[1]);
      if (attrs.Id && attrs.Target) {
        let target = attrs.Target.replace(/\\/g, '/');
        if (target.startsWith('/')) {
          target = target.slice(1);
        } else if (!target.startsWith('xl/')) {
          target = path.posix.normalize(`xl/${target}`);
        }
        relMap.set(attrs.Id, target);
      }
    }
  }

  const sheets = [];
  if (workbookBuf) {
    const wbXml = workbookBuf.toString('utf8');
    const sheetRe = /<sheet\b([^>]*?)\/?>/g;
    let m;
    let fallbackIndex = 1;
    while ((m = sheetRe.exec(wbXml)) !== null) {
      const attrs = parseXmlAttributes(m[1]);
      const name = attrs.name || `Sheet${fallbackIndex}`;
      const rid = attrs['r:id'] || attrs.id || '';
      const target =
        (rid && relMap.get(rid)) || `xl/worksheets/sheet${fallbackIndex}.xml`;
      if (entries.has(target)) {
        sheets.push({ name, path: target });
      }
      fallbackIndex += 1;
    }
  }

  if (sheets.length > 0) {
    return sheets;
  }

  // Fallback: discover xl/worksheets/sheetN.xml in numeric order
  const fallbackSheets = [];
  for (const entryName of entries.keys()) {
    const match = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(entryName);
    if (match) {
      fallbackSheets.push({
        order: Number(match[1]),
        name: `Sheet${match[1]}`,
        path: entryName,
      });
    }
  }
  fallbackSheets.sort((a, b) => a.order - b.order);
  return fallbackSheets.map(({ name, path: p }) => ({ name, path: p }));
}

function colRefToIndex(colLetters) {
  let idx = 0;
  for (let i = 0; i < colLetters.length; i += 1) {
    const code = colLetters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return idx - 1;
}

function extractCellValue(cellType, cellBody, sharedStrings) {
  if (!cellBody) return '';

  if (cellType === 'inlineStr') {
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tMatch;
    let text = '';
    while ((tMatch = tRe.exec(cellBody)) !== null) {
      text += decodeXmlEntities(tMatch[1]);
    }
    return text;
  }

  const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(cellBody);
  if (!vMatch) return '';
  const rawVal = decodeXmlEntities(vMatch[1]);

  if (cellType === 's') {
    const idx = Number.parseInt(rawVal, 10);
    return Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length
      ? sharedStrings[idx]
      : '';
  }

  if (cellType === 'b') {
    return rawVal === '1' || rawVal.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
  }

  if (cellType === 'str' || cellType === 'e') {
    return rawVal;
  }

  return rawVal;
}

function parseWorksheetRows(sheetXml, sharedStrings, { maxRowsPerSheet, maxCols }) {
  const rows = [];
  let truncatedRows = false;
  let truncatedCols = false;

  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  let rowMatch;
  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    const rowBody = rowMatch[1];
    const rowValues = [];
    let nextColIdx = 0;
    let hasNonEmpty = false;

    cellRe.lastIndex = 0;
    let cellMatch;
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = parseXmlAttributes(cellMatch[1]);
      const cellBody = cellMatch[2] || '';
      const cellType = attrs.t || '';
      const refMatch = attrs.r ? /^([A-Za-z]+)\d+$/.exec(attrs.r) : null;
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : nextColIdx;
      nextColIdx = colIdx + 1;

      if (colIdx < 0) continue;
      if (colIdx >= maxCols) {
        truncatedCols = true;
        continue;
      }

      const val = extractCellValue(cellType, cellBody, sharedStrings);
      if (val !== '') {
        hasNonEmpty = true;
      }
      while (rowValues.length <= colIdx) {
        rowValues.push('');
      }
      rowValues[colIdx] = val;
    }

    if (!hasNonEmpty) continue;

    if (rows.length >= maxRowsPerSheet) {
      truncatedRows = true;
      break;
    }
    rows.push(rowValues);
  }

  return { rows, truncatedRows, truncatedCols };
}

function sanitizeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function formatSheetMarkdown(name, { rows, truncatedRows, truncatedCols }, maxCols) {
  const lines = [`### Sheet: ${name}`];
  if (rows.length === 0) {
    lines.push('*(空工作表)*');
    return lines.join('\n');
  }

  const colCount = Math.min(
    maxCols,
    Math.max(1, ...rows.map((r) => r.length))
  );

  const formatRow = (row) => {
    const cells = [];
    for (let c = 0; c < colCount; c += 1) {
      cells.push(sanitizeMarkdownCell(row[c] ?? ''));
    }
    return `| ${cells.join(' | ')} |`;
  };

  lines.push(formatRow(rows[0]));
  lines.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
  for (let i = 1; i < rows.length; i += 1) {
    lines.push(formatRow(rows[i]));
  }

  if (truncatedRows || truncatedCols) {
    const notes = [];
    if (truncatedRows) notes.push(`仅展示前 ${rows.length} 行`);
    if (truncatedCols) notes.push(`最多 ${maxCols} 列`);
    lines.push(`*(已截断：${notes.join('，')})*`);
  }

  return lines.join('\n');
}

function truncateCleanly(text, maxChars) {
  if (text.length <= maxChars) return text;
  const suffix = '\n...(预览内容已截断)';
  if (maxChars <= suffix.length) {
    return text.slice(0, maxChars);
  }
  const sliced = text.slice(0, maxChars - suffix.length);
  const lastNewline = sliced.lastIndexOf('\n');
  const cut = lastNewline > Math.floor(sliced.length * 0.6) ? sliced.slice(0, lastNewline) : sliced;
  return `${cut}${suffix}`;
}

export function extractXlsxPreview(
  filePath,
  {
    maxSheets = 5,
    maxRowsPerSheet = 30,
    maxCols = 16,
    maxChars = DEFAULT_MAX_CHARS,
    maxZipEntryBytes = DEFAULT_MAX_ZIP_ENTRY_BYTES,
  } = {}
) {
  const buf = fs.readFileSync(filePath);
  const { entries, readEntryBuffer } = parseZipEntries(buf, { maxEntryBytes: maxZipEntryBytes });

  const sharedBuf = readEntryBuffer('xl/sharedStrings.xml');
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString('utf8')) : [];
  const sheets = resolveWorkbookSheets(entries, readEntryBuffer);

  const sections = [];
  const limit = Math.min(sheets.length, maxSheets);
  for (let i = 0; i < limit; i += 1) {
    const sheet = sheets[i];
    const sheetBuf = readEntryBuffer(sheet.path);
    if (!sheetBuf) continue;
    const parsed = parseWorksheetRows(sheetBuf.toString('utf8'), sharedStrings, {
      maxRowsPerSheet,
      maxCols,
    });
    sections.push(formatSheetMarkdown(sheet.name, parsed, maxCols));
  }

  if (sheets.length > maxSheets) {
    sections.push(`*(工作表共 ${sheets.length} 个，仅展示前 ${maxSheets} 个)*`);
  }

  const combined = sections.join('\n\n');
  return truncateCleanly(combined, maxChars);
}

export function extractTextPreview(filePath, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.length <= maxChars) {
    return raw;
  }
  const marker = `\n\n... [中间省略 ${raw.length - maxChars} 字符] ...\n\n`;
  if (maxChars <= marker.length + 20) {
    return raw.slice(0, maxChars);
  }
  const budget = maxChars - marker.length;
  const headLen = Math.floor(budget * 0.65);
  const tailLen = budget - headLen;
  return `${raw.slice(0, headLen)}${marker}${raw.slice(raw.length - tailLen)}`;
}

function resolveAttachmentMeta(attachment) {
  const localPath = attachment?.local_path || attachment?.localPath || '';
  const name = attachment?.name || attachment?.file_name || (localPath ? path.basename(localPath) : '');
  let sizeBytes =
    typeof attachment?.size_bytes === 'number' && Number.isFinite(attachment.size_bytes)
      ? attachment.size_bytes
      : null;

  if (sizeBytes === null && localPath) {
    try {
      sizeBytes = fs.statSync(localPath).size;
    } catch {
      sizeBytes = null;
    }
  }

  return {
    message_id: attachment?.message_id || '',
    key: attachment?.key || attachment?.file_key || '',
    type: attachment?.type || 'file',
    name,
    local_path: localPath,
    size_bytes: sizeBytes,
  };
}

export function extractAttachmentPreview(
  attachment,
  { maxBytes = DEFAULT_MAX_BYTES, maxChars = DEFAULT_MAX_CHARS } = {}
) {
  const meta = resolveAttachmentMeta(attachment);
  const label = meta.name || meta.key || meta.local_path || '未知附件';

  if (meta.size_bytes !== null && meta.size_bytes > maxBytes) {
    const sizeMb = (meta.size_bytes / (1024 * 1024)).toFixed(1);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
    return {
      ...meta,
      status: 'skipped_large',
      previewText: '',
      warning: `附件过大已跳过：${label}（${sizeMb} MB > ${limitMb} MB）`,
    };
  }

  const extSource = meta.name || meta.local_path || '';
  const ext = path.extname(extSource).toLowerCase();

  if (IMAGE_EXTENSIONS.has(ext) || meta.type === 'image') {
    return {
      ...meta,
      status: 'image',
      previewText: '',
    };
  }

  if (ext === '.xlsx') {
    if (!meta.local_path || !fs.existsSync(meta.local_path)) {
      return {
        ...meta,
        status: 'unsupported',
        previewText: '',
        warning: `附件本地文件缺失，无法解析：${label}`,
      };
    }
    try {
      const previewText = extractXlsxPreview(meta.local_path, { maxChars });
      return {
        ...meta,
        status: 'previewed',
        previewText,
      };
    } catch (err) {
      return {
        ...meta,
        status: 'error',
        previewText: '',
        warning: `XLSX 解析失败（${label}）：${err?.message || String(err)}`,
      };
    }
  }

  if (TEXT_EXTENSIONS.has(ext)) {
    if (!meta.local_path || !fs.existsSync(meta.local_path)) {
      return {
        ...meta,
        status: 'unsupported',
        previewText: '',
        warning: `附件本地文件缺失，无法读取：${label}`,
      };
    }
    try {
      const previewText = extractTextPreview(meta.local_path, { maxChars });
      return {
        ...meta,
        status: 'previewed',
        previewText,
      };
    } catch (err) {
      return {
        ...meta,
        status: 'error',
        previewText: '',
        warning: `文本附件读取失败（${label}）：${err?.message || String(err)}`,
      };
    }
  }

  const extHintMap = {
    '.xls': '旧版 .xls 表格暂不支持自动解析，建议另存为 .xlsx 或 .csv 后重试',
    '.pdf': 'PDF 文档暂不支持自动解析正文，建议截图关键页面或粘贴核心文字',
    '.doc': 'Word 文档（.doc）暂不支持自动解析，建议粘贴关键段落或导出为文本',
    '.docx': 'Word 文档（.docx）暂不支持自动解析，建议粘贴关键段落或导出为文本',
    '.ppt': 'PPT 文件暂不支持自动解析，建议截图关键页',
    '.pptx': 'PPT 文件暂不支持自动解析，建议截图关键页',
    '.zip': '压缩包（.zip）暂不支持自动解压读取，建议单独发送核心日志/表格',
    '.rar': '压缩包（.rar）暂不支持自动解压读取，建议单独发送核心日志/表格',
    '.7z': '压缩包（.7z）暂不支持自动解压读取，建议单独发送核心日志/表格',
  };
  const unsupportedReason = extHintMap[ext];

  return {
    ...meta,
    status: 'unsupported',
    previewText: '',
    ...(unsupportedReason ? { warning: `附件 ${label}：${unsupportedReason}` } : {}),
  };
}

export function extractAttachmentPreviews(attachments, opts = {}) {
  const list = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  const previews = [];
  const warnings = [];
  for (const att of list) {
    const preview = extractAttachmentPreview(att, opts);
    previews.push(preview);
    if (preview.warning) {
      warnings.push(preview.warning);
    }
  }
  return { previews, warnings };
}
