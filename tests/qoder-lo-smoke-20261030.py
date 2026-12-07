import json
import os
import subprocess
import tempfile
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill

candidates = [Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'LibreOffice/program/soffice.com', Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'LibreOffice/program/soffice.exe']
soffice = next((path for path in candidates if path.is_file()), None)
assert soffice is not None, 'LibreOffice executable not found'
version = subprocess.run([str(soffice), '--version'], capture_output=True, text=True, timeout=15, check=True).stdout.strip()
base = Path(tempfile.mkdtemp(prefix='lo-install-check-', dir=Path(__file__).parent))
source_dir = base / 'input'
output_dir = base / 'output'
source_dir.mkdir()
output_dir.mkdir()

wb = Workbook()
ws = wb.active
ws.title = '核对明细'
ws.append(['检查项', '输入数值', '公式结果'])
for row in [['正数', 125, '=B2*2'], ['零', 0, '=B3*2'], ['负数', -25, '=B4*2'], ['合计', None, '=SUM(C2:C4)'], ['原文等号', '=1+1', None], ['跨表引用', None, "='输入'!B2"], ['比率', None, '=B4/B2'], ['舍入', None, '=ROUND(1/3,2)'], ['空白计数', None, '=COUNTBLANK(B2:B9)']]:
    ws.append(row)
ws['B6'].data_type = 's'
ws['C8'].number_format = '0.0%'
ws.column_dimensions['A'].width = 20
ws.column_dimensions['B'].width = 20
ws.column_dimensions['C'].width = 20
for row in ws:
    for cell in row:
        cell.font = Font(name='Microsoft YaHei', size=11)
        cell.alignment = Alignment(vertical='center')
for cell in ws[1]:
    cell.fill = PatternFill('solid', fgColor='DCE6F1')
    cell.font = Font(name='Microsoft YaHei', size=11, bold=True)
inputs = wb.create_sheet('输入')
inputs.append(['名称', '金额'])
inputs.append(['跨表输入', 42])
source = source_dir / 'formula-check.xlsx'
wb.save(source)
wb.close()

bad_wb = Workbook()
bad_wb.active['A1'] = '=1/0'
bad_source = source_dir / 'expected-error.xlsx'
bad_wb.save(bad_source)
bad_wb.close()

for path in [source, bad_source]:
    proc = subprocess.run([str(soffice), '-env:UserInstallation=' + (base / 'profile').as_uri(), '--headless', '--norestore', '--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', str(output_dir), str(path)], capture_output=True, timeout=120)
    assert proc.returncode == 0, (proc.returncode, proc.stdout, proc.stderr)
    assert (output_dir / path.name).is_file(), (proc.stdout, proc.stderr)

result = output_dir / source.name
formulas = load_workbook(result, data_only=False)
values = load_workbook(result, data_only=True)
expected = {'C2': 250, 'C3': 0, 'C4': -50, 'C5': 200, 'C7': 42, 'C8': -0.2, 'C9': 0.33, 'C10': 4}
for address, expected_value in expected.items():
    assert formulas['核对明细'][address].data_type == 'f', address
    assert values['核对明细'][address].value == expected_value, (address, values['核对明细'][address].value, expected_value)
assert formulas['核对明细']['B6'].data_type == 's'
assert values['核对明细']['B6'].value == '=1+1'
errors = [f'{sheet.title}!{cell.coordinate}' for sheet in values for row in sheet for cell in row if cell.data_type == 'e']
assert not errors, errors
bad_values = load_workbook(output_dir / bad_source.name, data_only=True)
assert bad_values.active['A1'].data_type == 'e'
assert bad_values.active['A1'].value == '#DIV/0!'
formulas.close()
values.close()
bad_values.close()
print(json.dumps({'version': version, 'formula_cache_checks': len(expected), 'formula_errors': len(errors), 'original_equals_text_preserved': True, 'expected_div_zero_detected': True, 'test_directory': str(base), 'pilot_files_modified': False, 'gui_visual_verification': False}, ensure_ascii=True, indent=2))
