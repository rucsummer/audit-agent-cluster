import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, relative, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { validatePack } from "../src/material-pack.mjs";
import { TOOLS_DIR } from "../src/discipline-gates.mjs";
import { spawnPyCapture } from "../src/py-spawn.mjs";

const ASSEMBLE_PY = String.raw`
import hashlib, json, os, re, sys, tempfile
from decimal import Decimal
from pathlib import Path
from openpyxl import load_workbook
from openpyxl.packaging.custom import StringProperty

sys.path.insert(0, sys.argv[1])
from xlsx_workpaper import LAYOUT_PROPERTY, cell_value, text, validate_workbook, write_cell, write_table

root, issue_id, pack_id, paper = Path(sys.argv[2]), sys.argv[3], sys.argv[4], Path(sys.argv[5])
manifest_path = root / 'materials' / pack_id / 'manifest.json'
detail_path = manifest_path.with_name('detail.jsonl')
expected_hashes = sys.argv[6:8]
validate_only = sys.argv[8] == 'validate'
PROPERTY = 'audit-material-tables'
PREFIX = '全量明细—'
INDEX = '明细索引'
INDEX_TITLE = '各原始表的完整表名、底稿工作表与全量行数'
INDEX_HEADERS = ['原表名', '明细工作表', '总行数', '来源']
INDEX_SOURCE = '本问题原始明细资料'

class MaterialError(ValueError):
    pass

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def check_sources():
    if [digest(manifest_path), digest(detail_path)] != expected_hashes:
        raise MaterialError('素材版本在装配期间变化，拒绝发布')

def number(decimal, label):
    if not decimal.is_finite():
        raise ValueError(f'{label} 超过 Excel 数值范围，不得改值')
    digits = decimal.as_tuple().digits
    while len(digits) > 1 and digits[-1] == 0:
        digits = digits[:-1]
    if len(digits) > 15:
        raise ValueError(f'{label} 原数超过 Excel 数值精度，不得改值')
    magnitude = decimal.copy_abs()
    if magnitude > Decimal.from_float(sys.float_info.max) or (decimal != 0 and magnitude < Decimal.from_float(sys.float_info.min)):
        raise ValueError(f'{label} 超过 Excel 数值范围，不得静默改值或变为零')
    return float(decimal)

def source_tables():
    check_sources()
    manifest_bytes, detail_bytes = manifest_path.read_bytes(), detail_path.read_bytes()
    if [hashlib.sha256(value).hexdigest() for value in (manifest_bytes, detail_bytes)] != expected_hashes:
        raise ValueError('素材版本在装配期间变化，拒绝发布')
    manifest = json.loads(manifest_bytes.decode('utf-8'))
    if manifest['issueId'] != pack_id:
        raise ValueError('manifest 素材包号与受理素材包不符')  # 归属机制：manifest.issueId=素材包号（线索号），底稿问题号由 issue_id 承载
    records = [json.loads(line, parse_float=Decimal, parse_constant=Decimal) for line in detail_bytes.decode('utf-8').split('\n') if line.strip()]
    grouped = {}
    for record in records:
        grouped.setdefault(record.get('table', '_default'), []).append(record)
    if set(grouped) != {item['table'] for item in manifest['details']}:
        raise ValueError('manifest 与实际明细表全集不符')
    tables = []
    for declared in manifest['details']:
        name, rows = declared['table'], grouped[declared['table']]
        columns = list(dict.fromkeys(key for row in rows for key in row if key != 'table'))
        if 'columns' in declared:
            raw_cols = declared['columns']
            if not isinstance(raw_cols, list):
                raise ValueError(f'表「{name}」声明列不是数组')
            supplied = [c for c in raw_cols if c != 'table']  # 分组键 table 非数据列：actual 侧已排除（见上 columns 推导），声明侧同排除才对称——lane 误把 table 列入声明列时不致假退（数据列全集仍逐列核验，闸不减）
            if len(set(supplied)) != len(supplied) or set(supplied) != set(columns):
                raise ValueError(f'表「{name}」声明列与明细列全集不符')
            columns = supplied
        if not columns or len(columns) > 16384 or len(rows) != declared['rows'] or not rows or len(rows) + 2 > 1048576:
            raise ValueError(f'表「{name}」缺明细或超出 Excel 容量或行数不符')
        for column in columns:
            text(column, f'表「{name}」列名')
        values = [[row.get(column) for column in columns] for row in rows]
        for line, row in enumerate(values, 1):
            for column, value in enumerate(row, 1):
                label = f'问题「{issue_id}」表「{name}」第{line}行第{column}列'
                if isinstance(value, Decimal):
                    value = row[column - 1] = number(value, label)
                if isinstance(value, list):
                    value = row[column - 1] = '、'.join(str(v) for v in value)  # 多值字段忠实拍平（顿号连接，不猜写内容）
                if isinstance(value, dict):
                    value = row[column - 1] = json.dumps(value, ensure_ascii=False)  # 嵌套对象原样序列化照录（不改内容）
                cell_value(value, label)
        tables.append({'table': name, 'columns': columns, 'values': values, 'rows': len(rows)})
    return tables

def original(value):
    if value == '':
        return ('inlineStr', None)
    return ('b' if isinstance(value, bool) else 's' if isinstance(value, str) else 'n', value)

def check_table(ws, table, start=3, end=None, columns=None):
    headers = columns or table['columns']
    end = end if end is not None else ws.max_row
    if end - start + 1 != table['rows']:
        raise ValueError(f'表「{table["table"]}」行数不符：须全量{table["rows"]}行，实际{end-start+1}行')
    positions = [table['columns'].index(column) for column in headers]
    expected = [tuple(original(row[index]) for index in positions) for row in table['values']]
    actual = []
    for row_index in range(start, end + 1):
        values = []
        for column in range(1, len(headers) + 1):
            if (row_index, column) not in ws._cells:
                raise ValueError(f'表「{table["table"]}」第{row_index}行第{column}列缺物理原始单元格')
            cell = ws.cell(row_index, column)
            values.append((cell.data_type, cell.value))
        actual.append(tuple(values))
    if actual != expected:
        raise ValueError(f'表「{table["table"]}」实际单元格与原始值不符（含原始行序、重复行、类型与全量核对）')

def check_a(wb, layout, tables):
    by_name = {table['table']: table for table in tables}
    covered = set()
    for sheet in layout['sheets']:
        if sheet['kind'] != 'analysis':
            continue
        for section in sheet['sections']:
            if section['zone'] != 'A':
                continue
            name = section['title']
            if name not in by_name:
                raise ValueError(f'A区具名明细「{name}」未对应 manifest 原表名')
            table, headers = by_name[name], section['headers']
            if len(headers) != len(set(headers)) or set(headers) != set(table['columns']):
                raise ValueError(f'A区表「{name}」列全集与原始表不符')
            ws = wb[sheet['name']]
            if [ws.cell(section['headerRow'], column).value for column in range(1, len(headers)+1)] != headers:
                raise ValueError(f'A区表「{name}」实际表头与原表不符')
            check_table(ws, table, section['dataStart'], section['dataEnd'], headers)
            covered.add(name)
    missing = [name for name in by_name if name not in covered]
    if missing:
        raise ValueError(f'原表未在任何A区全量抄入：{"、".join(missing)}')

def read_mapping(wb):
    if PROPERTY not in wb.custom_doc_props.names:
        raise ValueError('缺全量明细表名可逆映射')
    mapping = json.loads(wb.custom_doc_props[PROPERTY].value)
    if mapping.get('schemaVersion') != 1 or mapping.get('issueId') != issue_id or mapping.get('sourceHashes') != expected_hashes or not isinstance(mapping.get('tables'), list):
        raise ValueError('全量明细映射版本或问题号或素材版本不符')
    return mapping

def check_details(wb, tables):
    mapping = read_mapping(wb)
    items = mapping['tables']
    if [item['table'] for item in items] != [table['table'] for table in tables]:
        raise ValueError('全量明细映射与 manifest 表名全集不符')
    sheets = [item['sheet'] for item in items]
    if len(set(name.casefold() for name in sheets)) != len(sheets):
        raise ValueError('全量明细映射工作表重名')
    extras = [name for name in wb.sheetnames if name.startswith(PREFIX) and name not in sheets]
    if extras:
        raise ValueError(f'未声明的全量明细表：{extras}')
    for item, table in zip(items, tables):
        name = table['table']
        if item['sheet'] not in wb.sheetnames:
            raise ValueError(f'表「{name}」缺对应全量明细工作表')
        ws = wb[item['sheet']]
        if item['rows'] != table['rows'] or item['columns'] != table['columns'] or ws.max_column != len(table['columns']):
            raise ValueError(f'表「{name}」映射行数或列全集不符')
        if [cell.value for cell in ws[2]] != table['columns'] or any(cell.data_type != 's' for cell in ws[2]):
            raise ValueError(f'表「{name}」实际明细表头不符')
        check_table(ws, table)
    check_index(wb, items)
    return mapping

def check_index(wb, items):
    if INDEX not in wb.sheetnames:
        raise ValueError(f'缺可见的{INDEX}')
    ws = wb[INDEX]
    if ws.sheet_state != 'visible':
        raise ValueError(f'{INDEX}被隐藏，审计人员无法查看')
    expected = [[('s', INDEX_TITLE)], [('s', header) for header in INDEX_HEADERS]]
    expected += [[('s', item['table']), ('s', item['sheet']), ('n', item['rows']), ('s', INDEX_SOURCE)] for item in items]
    actual = []
    for row_index in range(1, ws.max_row + 1):
        row = [(cell.data_type, cell.value) for cell in ws[row_index]]
        while row and row[-1][1] is None:
            row.pop()
        actual.append(row)
    if actual != expected or any(type(cell.value) is not int for cell in ws['C'][2:]):
        raise ValueError(f'{INDEX}内容与全量明细映射不符（须逐表列明原表名、明细工作表、全量行数与业务来源，顺序一致）')

def sheet_name(raw, used):
    full = PREFIX + raw
    clean = re.sub(r'[\[\]:*?/\\]', '_', full).strip("'")
    name = clean
    if clean != full or len(clean) > 31 or clean.casefold() in used:
        suffix = '-' + hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]
        name = clean[:31-len(suffix)] + suffix
    if name.casefold() in used:
        raise ValueError(f'表「{raw}」映射工作表名冲突')
    text(name, f'表「{raw}」工作表名')
    used.add(name.casefold())
    return name

try:
    try:
        tables = source_tables()
    except MaterialError:
        raise
    except Exception as error:
        raise MaterialError(str(error)) from error
    wb = load_workbook(paper)
    try:
        layout = json.loads(wb.custom_doc_props[LAYOUT_PROPERTY].value)
        if layout.get("structure", "abc") != "logic":
            check_a(wb, layout, tables)
        if validate_only or PROPERTY in wb.custom_doc_props.names:
            result = check_details(wb, tables)
            validate_workbook(paper)
            # 正本公式健康扫描（2026-11-05）：错误值单元格非零即 PAPER 缺陷（写手返工）——fail-closed。
            errs = [f'{w.title}!{c.coordinate}={c.value}' for w in wb.worksheets for row in w.iter_rows() for c in row if c.data_type == 'e']
            if errs:
                raise ValueError(f'底稿含公式错误值 {len(errs)} 处（{"、".join(errs[:5])}等）——须修复后重交')
            check_sources()
        else:
            extras = [name for name in wb.sheetnames if name.startswith(PREFIX) or name == INDEX]
            if extras:
                raise ValueError(f'无受控映射的明细表：{extras}')
            validate_workbook(paper)
            used = {name.casefold() for name in wb.sheetnames}
            items = []
            for table in tables:
                name = sheet_name(table['table'], used)
                ws = wb.create_sheet(name)
                formulas = {}
                write_cell(ws, 1, 1, f'原表名：{table["table"]}；来源：本问题原始明细资料；全量{table["rows"]}行', formulas)
                mapped = write_table(ws, 2, table['columns'], table['values'], formulas)
                ws.freeze_panes = 'A3'
                layout['sheets'].append({'name': name, 'kind': 'detail', 'table': mapped, 'formulas': formulas})
                items.append({'table': table['table'], 'sheet': name, 'columns': table['columns'], 'rows': table['rows']})
            ws = wb.create_sheet(INDEX)
            formulas = {}
            write_cell(ws, 1, 1, INDEX_TITLE, formulas)
            index = write_table(ws, 2, INDEX_HEADERS, [[item['table'], item['sheet'], item['rows'], INDEX_SOURCE] for item in items], formulas)
            layout['sheets'].append({'name': INDEX, 'kind': 'detail', 'table': index, 'formulas': formulas})
            wb.custom_doc_props[LAYOUT_PROPERTY].value = json.dumps(layout, ensure_ascii=False)
            result = {'schemaVersion': 1, 'issueId': issue_id, 'sourceHashes': expected_hashes, 'tables': items}
            wb.custom_doc_props.append(StringProperty(name=PROPERTY, value=json.dumps(result, ensure_ascii=False)))
            handle, staged = tempfile.mkstemp(prefix='.assemble-', suffix='.xlsx', dir=paper.parent)
            os.close(handle)
            try:
                wb.save(staged)
                saved = load_workbook(staged)
                try:
                    if layout.get("structure", "abc") != "logic":
                        check_a(saved, layout, tables)
                    check_details(saved, tables)
                finally:
                    saved.close()
                validate_workbook(staged)
                check_sources()
                # Successful replacement commits this validated snapshot. Later
                # external source edits invalidate future checks, not this commit.
                os.replace(staged, paper)
            finally:
                if Path(staged).exists():
                    Path(staged).unlink()
        print(json.dumps({'ok': True, 'issueId': issue_id, 'out': str(paper), 'sourceHashes': result['sourceHashes'], 'tables': result['tables']}, ensure_ascii=False))
    finally:
        wb.close()
except Exception as error:
    kind = 'material' if isinstance(error, MaterialError) else 'exec' if isinstance(error, (PermissionError, MemoryError, TimeoutError)) else 'paper'
    print(json.dumps({'ok': False, 'issueId': issue_id, 'kind': kind, 'error': str(error)}, ensure_ascii=False))
    sys.exit(1)
`;

const failed = (message, code = "PAPER") => Object.assign(new Error(message), { code });
const KIND_CODE = { paper: "PAPER", material: "MATERIAL", exec: "EXEC" };

/** 失败带 code：PAPER=底稿本身不合格（交写手返工）、MATERIAL=素材包问题（回上游）、EXEC=执行环境故障（可重试，不算谁的质量缺陷）。 */
export async function assembleWorkpaper(projectRoot, issueId, { file, validateOnly = false, packId } = {}) {
  if (!/^ISS-[A-Za-z0-9-]+$/.test(issueId)) throw failed(`非法问题号 ${issueId}`, "MATERIAL");
  packId ??= issueId; // 施工单 #4-#6：底稿命名挂问题号、素材包挂线索号（sourceClues[0]）；缺省同号=旧行为兼容
  const pack = validatePack(projectRoot, packId);
  if (!pack.ok) throw failed(`${issueId}：${pack.failures.join("；")}`, "MATERIAL");
  const directory = join(projectRoot, "analysis", "底稿");
  const candidates = existsSync(directory) ? readdirSync(directory).filter((name) => name.startsWith(`底稿_${issueId}_`) && extname(name).toLowerCase() === ".xlsx" && statSync(join(directory, name)).isFile()) : [];
  if (candidates.length !== 1) throw failed(`${issueId}：须有唯一 xlsx 底稿，实际 ${candidates.length} 份`);
  file ??= join(directory, candidates[0]);
  const paper = resolve(projectRoot, file);
  if (extname(paper).toLowerCase() !== ".xlsx") throw failed(`${issueId}：只受理 xlsx 底稿，不修改历史 Markdown`);
  if (!existsSync(paper) || !statSync(paper).isFile()) throw failed(`${issueId}：xlsx 底稿缺失`);
  // native 取磁盘真实大小写，才能与目录枚举出的唯一候选逐字比对。
  const within = relative(realpathSync.native(directory), realpathSync.native(paper));
  if (within !== candidates[0]) throw failed(`${issueId}：底稿须为 analysis/底稿 下唯一的本问题底稿，不受理子目录或其他文件`);
  if (!paper.split(/[\\/]/).at(-1).startsWith(`底稿_${issueId}_`)) throw failed(`${issueId}：xlsx 文件名与问题号不符`);
  const result = await spawnPyCapture("-B", ["-c", ASSEMBLE_PY, TOOLS_DIR, projectRoot, issueId, packId, paper, ...pack.sourceHashes, validateOnly ? "validate" : "assemble"], { cwd: projectRoot, nullExitCode: 1, spawnErrorCode: 1 });
  if (result.code !== 0) {
    let kind;
    try { kind = JSON.parse(result.out.trim().split("\n").at(-1)).kind; } catch { /* 无结构化输出＝进程没跑起来或崩在受控区外 */ }
    throw failed(`${issueId}：${result.text.trim()}`, KIND_CODE[kind] ?? "EXEC");
  }
  return JSON.parse(result.out.trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const arg = (key) => { const i = argv.indexOf(`--${key}`); return i >= 0 ? argv[i + 1] : undefined; };
  const root = arg("project-root"), issues = (arg("issues") ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!root || !issues.length || (arg("workpaper") && issues.length !== 1)) {
    console.error("用法：--project-root <根> --issues ISS-1,ISS-2 [--workpaper 单份.xlsx] [--validate]");
    process.exitCode = 2;
  } else {
    for (const issueId of issues) {
      try {
        console.log(JSON.stringify(await assembleWorkpaper(root, issueId, { file: arg("workpaper"), validateOnly: argv.includes("--validate") })));
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    }
  }
}
